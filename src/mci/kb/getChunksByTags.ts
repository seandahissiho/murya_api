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

const intersectSets = (left: Set<string>, right: Set<string>) =>
    new Set<string>(Array.from(left).filter((value) => right.has(value)));

type TagFilterGroup = {
    tagType: KBTagType;
    tagValues: string[];
};

const resolveChunkIdsForTagGroup = async (
    tagType: KBTagType,
    tagValue: string,
): Promise<Set<string>> => {
    const [chunkTags, documentTags] = await Promise.all([
        prisma.kBChunkTag.findMany({
            where: {
                tagType,
                tagValue,
            },
            select: { chunkId: true },
        }),
        prisma.kBDocumentTag.findMany({
            where: {
                tagType,
                tagValue,
            },
            select: { documentId: true },
        }),
    ]);

    const chunkIds = new Set<string>(chunkTags.map((tag) => tag.chunkId));
    const documentIds = Array.from(
        new Set(documentTags.map((tag) => tag.documentId)),
    );

    if (documentIds.length > 0) {
        const documentChunks = await prisma.kBChunk.findMany({
            where: { documentId: { in: documentIds } },
            select: { id: true },
        });
        documentChunks.forEach((chunk) => chunkIds.add(chunk.id));
    }

    return chunkIds;
};

const getChunksByTagGroups = async (
    tagGroups: TagFilterGroup[],
    limit: number,
): Promise<KBTaggedChunk[]> => {
    let matchingChunkIds: Set<string> | null = null;

    for (const group of tagGroups) {
        const chunkIds = new Set<string>();
        for (const value of group.tagValues) {
            const resolved = await resolveChunkIdsForTagGroup(group.tagType, value);
            resolved.forEach((chunkId) => chunkIds.add(chunkId));
        }

        if (chunkIds.size === 0) {
            return [];
        }

        matchingChunkIds = matchingChunkIds
            ? intersectSets(matchingChunkIds, chunkIds)
            : chunkIds;

        if (matchingChunkIds.size === 0) {
            return [];
        }
    }

    const chunks = await prisma.kBChunk.findMany({
        where: {
            id: { in: Array.from(matchingChunkIds ?? []) },
        },
        include: {
            document: true,
            tags: true,
        },
        orderBy: [
            { documentId: "asc" },
            { indexInDoc: "asc" },
        ],
        take: limit,
    });

    return dedupeChunks(
        chunks.map((chunk) =>
            mapChunkWithTags(
                chunk as KBChunk & {
                    document: KBDocument;
                    tags: KBChunkTag[];
                },
            ),
        ),
        limit,
    );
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

/**
 * Récupère des chunks taggés à la fois pour un métier et une compétence donnés.
 */
export async function getChunksByJobAndCompetency(
    jobSlug: string,
    competencySlug: string,
    limit = 20,
): Promise<KBTaggedChunk[]> {
    if (!jobSlug || jobSlug.trim().length === 0) {
        throw new Error("jobSlug is empty");
    }

    if (!competencySlug || competencySlug.trim().length === 0) {
        throw new Error("competencySlug is empty");
    }

    return getChunksByTagGroups(
        [
            { tagType: KBTagType.JOB, tagValues: [jobSlug] },
            { tagType: KBTagType.COMPETENCY, tagValues: [competencySlug] },
        ],
        limit,
    );
}

export async function getChunksByJobsAndCompetency(
    jobSlugs: string[],
    competencySlug: string,
    limit = 20,
): Promise<KBTaggedChunk[]> {
    const normalizedJobSlugs = Array.from(
        new Set(jobSlugs.filter((slug) => slug.trim().length > 0)),
    );

    if (normalizedJobSlugs.length === 0) {
        throw new Error("jobSlugs is empty");
    }

    if (!competencySlug || competencySlug.trim().length === 0) {
        throw new Error("competencySlug is empty");
    }

    return getChunksByTagGroups(
        [
            { tagType: KBTagType.JOB, tagValues: normalizedJobSlugs },
            { tagType: KBTagType.COMPETENCY, tagValues: [competencySlug] },
        ],
        limit,
    );
}
