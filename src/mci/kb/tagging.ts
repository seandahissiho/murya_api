// src/kb/tagging.ts
import { KBTagType, Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";

type TagDocumentInput = {
    documentId: string;

    // identifiants normalisés Murya ( à aligner avec tes tables Job / Competency )
    slugs?: string[];   // ex: ["product_manager", "sales_b2b"]
    competencySlugs?: string[];      // ex: ["prioriser_le_backlog", "mener_des_interviews"]
    competencySubfamilySlugs?: string[]; // ex: ["product_discovery"]
    competencyFamilySlugs?: string[]; // ex: ["product_management"]
    topics?: string[];               // ex: ["product_strategy", "user_research"]
    levels?: string[];               // ex: ["beginner", "advanced"]
    formats?: string[];              // ex: ["guide", "case_study"];

    confidence?: number;             // par défaut 1.0 pour du manuel
};
type TagChunkInput = {
    chunkId: string;

    slugs?: string[];
    competencySlugs?: string[];
    competencySubfamilySlugs?: string[];
    competencyFamilySlugs?: string[];
    topics?: string[];
    levels?: string[];
    formats?: string[];

    confidence?: number;
};

const buildDocumentTagData = (
    documentId: string,
    {
        slugs = [],
        competencySlugs = [],
        competencySubfamilySlugs = [],
        competencyFamilySlugs = [],
        topics = [],
        levels = [],
        formats = [],
        confidence = 1.0,
    }: Omit<TagDocumentInput, "documentId">,
): Prisma.KBDocumentTagCreateManyInput[] => {
    const tagsData: Prisma.KBDocumentTagCreateManyInput[] = [];

    for (const job of slugs) {
        tagsData.push({ documentId, tagType: KBTagType.JOB, tagValue: job, confidence });
    }

    for (const comp of competencySlugs) {
        tagsData.push({ documentId, tagType: KBTagType.COMPETENCY, tagValue: comp, confidence });
    }

    for (const subfamily of competencySubfamilySlugs) {
        tagsData.push({
            documentId,
            tagType: KBTagType.COMPETENCY_SUBFAMILY,
            tagValue: subfamily,
            confidence,
        });
    }

    for (const family of competencyFamilySlugs) {
        tagsData.push({
            documentId,
            tagType: KBTagType.COMPETENCY_FAMILY,
            tagValue: family,
            confidence,
        });
    }

    for (const topic of topics) {
        tagsData.push({ documentId, tagType: KBTagType.TOPIC, tagValue: topic, confidence });
    }

    for (const level of levels) {
        tagsData.push({ documentId, tagType: KBTagType.LEVEL, tagValue: level, confidence });
    }

    for (const format of formats) {
        tagsData.push({ documentId, tagType: KBTagType.FORMAT, tagValue: format, confidence });
    }

    return tagsData;
};

const buildChunkTagData = (
    chunkId: string,
    {
        slugs = [],
        competencySlugs = [],
        competencySubfamilySlugs = [],
        competencyFamilySlugs = [],
        topics = [],
        levels = [],
        formats = [],
        confidence = 1.0,
    }: Omit<TagChunkInput, "chunkId">,
): Prisma.KBChunkTagCreateManyInput[] => {
    const tagsData: Prisma.KBChunkTagCreateManyInput[] = [];

    for (const job of slugs) {
        tagsData.push({ chunkId, tagType: KBTagType.JOB, tagValue: job, confidence });
    }

    for (const comp of competencySlugs) {
        tagsData.push({ chunkId, tagType: KBTagType.COMPETENCY, tagValue: comp, confidence });
    }

    for (const subfamily of competencySubfamilySlugs) {
        tagsData.push({
            chunkId,
            tagType: KBTagType.COMPETENCY_SUBFAMILY,
            tagValue: subfamily,
            confidence,
        });
    }

    for (const family of competencyFamilySlugs) {
        tagsData.push({
            chunkId,
            tagType: KBTagType.COMPETENCY_FAMILY,
            tagValue: family,
            confidence,
        });
    }

    for (const topic of topics) {
        tagsData.push({ chunkId, tagType: KBTagType.TOPIC, tagValue: topic, confidence });
    }

    for (const level of levels) {
        tagsData.push({ chunkId, tagType: KBTagType.LEVEL, tagValue: level, confidence });
    }

    for (const format of formats) {
        tagsData.push({ chunkId, tagType: KBTagType.FORMAT, tagValue: format, confidence });
    }

    return tagsData;
};

/**
 * Tagging manuel d'un KBDocument :
 * - JOB: Job.slug
 * - COMPETENCY: Competency.slug
 * - TOPIC / LEVEL / FORMAT: texte libre structuré
 */
export async function tagDocument(input: TagDocumentInput) {
    const {
        documentId,
        slugs = [],
        competencySlugs = [],
        competencySubfamilySlugs = [],
        competencyFamilySlugs = [],
        topics = [],
        levels = [],
        formats = [],
        confidence = 1.0,
    } = input;

    // On vérifie que le document existe ( sécurité )
    const doc = await prisma.kBDocument.findUnique({
        where: { id: documentId },
        select: { id: true, title: true },
    });

    if (!doc) {
        throw new Error(`KBDocument not found: ${documentId}`);
    }

    const tagsData = buildDocumentTagData(documentId, {
        slugs,
        competencySlugs,
        competencySubfamilySlugs,
        competencyFamilySlugs,
        topics,
        levels,
        formats,
        confidence,
    });

    if (tagsData.length === 0) {
        return { createdTags: 0 };
    }

    await prisma.kBDocumentTag.createMany({
        data: tagsData,
        skipDuplicates: true, // évite de recréer mille fois le même tag
    });

    const chunks = await prisma.kBChunk.findMany({
        where: { documentId },
        select: { id: true },
    });

    const chunkTagsData = chunks.flatMap((chunk) =>
        buildChunkTagData(chunk.id, {
            slugs,
            competencySlugs,
            competencySubfamilySlugs,
            competencyFamilySlugs,
            topics,
            levels,
            formats,
            confidence,
        }),
    );

    if (chunkTagsData.length > 0) {
        await prisma.kBChunkTag.createMany({
            data: chunkTagsData,
            skipDuplicates: true,
        });
    }

    return { createdTags: tagsData.length, propagatedChunkTags: chunkTagsData.length };
}

/**
 * Tagging manuel d'un KBChunk (plus fin que le document).
 */
export async function tagChunk(input: TagChunkInput) {
    const {
        chunkId,
        slugs = [],
        competencySlugs = [],
        competencySubfamilySlugs = [],
        competencyFamilySlugs = [],
        topics = [],
        levels = [],
        formats = [],
        confidence = 1.0,
    } = input;

    const chunk = await prisma.kBChunk.findUnique({
        where: { id: chunkId },
        select: { id: true, documentId: true },
    });

    if (!chunk) {
        throw new Error(`KBChunk not found: ${chunkId}`);
    }

    const tagsData = buildChunkTagData(chunkId, {
        slugs,
        competencySlugs,
        competencySubfamilySlugs,
        competencyFamilySlugs,
        topics,
        levels,
        formats,
        confidence,
    });

    if (tagsData.length === 0) {
        return { createdTags: 0 };
    }

    await prisma.kBChunkTag.createMany({
        data: tagsData,
        skipDuplicates: true,
    });

    return { createdTags: tagsData.length };
}
