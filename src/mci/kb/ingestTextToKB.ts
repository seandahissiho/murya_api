// src/kb/ingestTextToKB.ts
import { KBSourceType } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { upsertKbPoints } from "../../config/qdrant";
import { litellmClient } from "../llm/litellm-adapter";
import { chunkText } from "./chunkText";

type IngestTextInput = {
    title: string;
    rawText: string;
    formattedText?: string;
    sourceType?: KBSourceType;
    sourceUrl?: string;
    language?: string; // "fr", "en", etc.
};

/**
 * Ingestion d'un texte brut dans la KB :
 * - crée un KBDocument
 * - découpe en chunks
 * - génère des embeddings OpenAI pour chaque chunk
 * - enregistre les KBChunk
 */
export async function ingestTextToKB(input: IngestTextInput) {
    const {
        title,
        rawText,
        formattedText,
        sourceType = KBSourceType.ARTICLE,
        sourceUrl,
        language,
    } = input;

    if (!rawText || rawText.trim().length === 0) {
        throw new Error("rawText is empty");
    }

    let documentId: string | null = null;

    try {
        // 1) Création du document
        const document = await prisma.kBDocument.create({
            data: {
                title,
                rawText,
                formattedText,
                sourceType,
                sourceUrl,
                language,
            },
        });
        documentId = document.id;

        // 2) Découpage en chunks
        const chunks = chunkText(formattedText ?? rawText, 1000, 200);

        if (chunks.length === 0) {
            throw new Error("No chunks produced from formattedText / rawText");
        }

        console.log(
            `KBDocument créé (id=${document.id}), ${chunks.length} chunk(s) à vectoriser`
        );

        // 3) Génération des embeddings pour chaque chunk en une seule requête
        const embeddings = await litellmClient.embedBatch(chunks);

        if (embeddings.length !== chunks.length) {
            throw new Error(
                `Nombre d'embeddings (${embeddings.length}) != nombre de chunks (${chunks.length})`
            );
        }

        // 4) Sauvegarde des chunks + embeddings en BDD
        const chunkRows = chunks.map((chunkText, index) => {
            const embedding = embeddings[index];
            return {
                documentId: document.id,
                indexInDoc: index,
                text: chunkText,
                embedding: embedding as unknown as object,
            };
        });

        await prisma.kBChunk.createMany({
            data: chunkRows,
        });

        const createdChunks = await prisma.kBChunk.findMany({
            where: { documentId: document.id },
            orderBy: { indexInDoc: "asc" },
            select: {
                id: true,
                documentId: true,
                text: true,
            },
        });

        const qdrantUpserted = await upsertKbPoints(
            createdChunks.map((chunk, index) => ({
                id: chunk.id,
                vector: embeddings[index],
                payload: {
                    chunkId: chunk.id,
                    documentId: chunk.documentId,
                    documentTitle: document.title,
                    text: chunk.text,
                },
            })),
        );

        if (!qdrantUpserted) {
            throw new Error("Qdrant upsert failed for KB chunks");
        }

        console.log(
            `Ingestion KB terminée: documentId=${document.id}, chunks=${chunks.length}`
        );

        return {
            documentId: document.id,
            chunksCount: chunks.length,
        };
    } catch (error) {
        if (documentId) {
            try {
                await prisma.kBDocument.delete({
                    where: { id: documentId },
                });
            } catch (cleanupError) {
                console.error(`[ingestTextToKB] failed to rollback document ${documentId}`, cleanupError);
            }
        }

        throw error;
    }
}
