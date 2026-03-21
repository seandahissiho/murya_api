// src/kb/getChunksByTags.ts
import { prisma } from "../lib/prisma";
import { KBTagType, KBChunk, KBDocument, KBChunkTag } from "@prisma/client";

export type KBTaggedChunk = {
    chunkId: string;
    documentId: string;
    documentTitle: string;
    indexInDoc: number;
    text: string;
    tags: {
        jobTags: string[];
        competencyTags: string[];
        competencySubfamilyTags: string[];
        competencyFamilyTags: string[];
    };
};

const mapChunkWithTags = (
    chunk: KBChunk & {
        document: KBDocument;
        tags: KBChunkTag[];
    },
): KBTaggedChunk => {
    const jobTags = chunk.tags
        .filter((t) => t.tagType === KBTagType.JOB)
        .map((t) => t.tagValue);

    const competencyTags = chunk.tags
        .filter((t) => t.tagType === KBTagType.COMPETENCY)
        .map((t) => t.tagValue);

    const competencySubfamilyTags = chunk.tags
        .filter((t) => t.tagType === KBTagType.COMPETENCY_SUBFAMILY)
        .map((t) => t.tagValue);

    const competencyFamilyTags = chunk.tags
        .filter((t) => t.tagType === KBTagType.COMPETENCY_FAMILY)
        .map((t) => t.tagValue);

    return {
        chunkId: chunk.id,
        documentId: chunk.documentId,
        documentTitle: chunk.document.title,
        indexInDoc: chunk.indexInDoc,
        text: chunk.text,
        tags: {
            jobTags,
            competencyTags,
            competencySubfamilyTags,
            competencyFamilyTags,
        },
    };
};

const dedupeChunks = (chunks: KBTaggedChunk[], limit: number) => {
    const seen = new Set<string>();
    const deduped: KBTaggedChunk[] = [];

    for (const chunk of chunks) {
        if (seen.has(chunk.chunkId)) {
            continue;
        }
        seen.add(chunk.chunkId);
        deduped.push(chunk);
        if (deduped.length >= limit) {
            break;
        }
    }

    return deduped;
};

const getChunksViaDocumentTags = async (
    tagType: KBTagType,
    tagValue: string,
    limit: number,
): Promise<KBTaggedChunk[]> => {
    const documents = await prisma.kBDocument.findMany({
        where: {
            tags: {
                some: {
                    tagType,
                    tagValue,
                },
            },
        },
        include: {
            chunks: {
                include: {
                    tags: true,
                },
                orderBy: { indexInDoc: "asc" },
            },
        },
        take: limit,
    });

    return dedupeChunks(
        documents.flatMap((document) =>
            document.chunks.map((chunk) =>
                mapChunkWithTags({
                    ...chunk,
                    document,
                }),
            ),
        ),
        limit,
    );
};

/**
 * Récupère des chunks taggés pour un métier donné (Job.slug)
 */
export async function getChunksByJob(
    slug: string,
    limit = 20
): Promise<KBTaggedChunk[]> {
    if (!slug || slug.trim().length === 0) {
        throw new Error("slug is empty");
    }

    // 1) On récupère les tags de chunks correspondant à ce job
    const chunkTags = await prisma.kBChunkTag.findMany({
        where: {
            tagType: KBTagType.JOB,
            tagValue: slug,
        },
        include: {
            chunk: {
                include: {
                    document: true,
                    tags: true, // nécessite relation "tags" sur KBChunk (voir note plus bas)
                },
            },
        },
        take: limit,
    });

    // 2) On transforme en structure simple
    const results: KBTaggedChunk[] = chunkTags.map((ct) => mapChunkWithTags(
        ct.chunk as KBChunk & {
            document: KBDocument;
            tags: KBChunkTag[];
        },
    ));

    if (results.length > 0) {
        return results;
    }

    return getChunksViaDocumentTags(KBTagType.JOB, slug, limit);
}

/**
 * Récupère des chunks taggés pour une compétence donnée (Competency.slug)
 */
export async function getChunksByCompetency(
    competencySlug: string,
    limit = 20
): Promise<KBTaggedChunk[]> {
    if (!competencySlug || competencySlug.trim().length === 0) {
        throw new Error("competencySlug is empty");
    }

    const chunkTags = await prisma.kBChunkTag.findMany({
        where: {
            tagType: KBTagType.COMPETENCY,
            tagValue: competencySlug,
        },
        include: {
            chunk: {
                include: {
                    document: true,
                    tags: true,
                },
            },
        },
        take: limit,
    });

    const results: KBTaggedChunk[] = chunkTags.map((ct) => mapChunkWithTags(
        ct.chunk as KBChunk & {
            document: KBDocument;
            tags: KBChunkTag[];
        },
    ));

    if (results.length > 0) {
        return results;
    }

    return getChunksViaDocumentTags(KBTagType.COMPETENCY, competencySlug, limit);
}
