// src/kb/searchInKB.ts
import { prisma } from "../lib/prisma";
import { searchKbPoints } from "../../config/qdrant";
import { litellmClient } from "../llm/litellm-adapter";
import { KBTagType } from "@prisma/client";


type KBTagFilters = {
    jobs?: string[];
    competencies?: string[];
    competencySubfamilies?: string[];
    competencyFamilies?: string[];
};


type SearchInKBInput = {
    query: string;
    topK?: number;
    tagFilters?: KBTagFilters;
};

export type KBSearchResult = {
    chunkId: string;
    documentId: string;
    documentTitle: string;
    score: number;
    text: string;
};

type TagFilterGroup = {
    tagType: KBTagType;
    values: string[];
};

const buildTagFilterGroups = (tagFilters?: KBTagFilters): TagFilterGroup[] => {
    if (!tagFilters) {
        return [];
    }

    const groups: TagFilterGroup[] = [];
    const { jobs = [], competencies = [], competencySubfamilies = [], competencyFamilies = [] } = tagFilters;

    if (jobs.length > 0) {
        groups.push({tagType: KBTagType.JOB, values: jobs});
    }

    if (competencies.length > 0) {
        groups.push({tagType: KBTagType.COMPETENCY, values: competencies});
    }

    if (competencySubfamilies.length > 0) {
        groups.push({tagType: KBTagType.COMPETENCY_SUBFAMILY, values: competencySubfamilies});
    }

    if (competencyFamilies.length > 0) {
        groups.push({tagType: KBTagType.COMPETENCY_FAMILY, values: competencyFamilies});
    }

    return groups;
};

const intersectSets = (left: Set<string>, right: Set<string>) =>
    new Set<string>(Array.from(left).filter((value) => right.has(value)));

const resolveChunkIdsForTagFilters = async (tagFilters?: KBTagFilters) => {
    const filterGroups = buildTagFilterGroups(tagFilters);
    if (filterGroups.length === 0) {
        return undefined;
    }

    let matchingChunkIds: Set<string> | null = null;

    for (const group of filterGroups) {
        const [chunkTags, documentTags] = await Promise.all([
            prisma.kBChunkTag.findMany({
                where: {
                    tagType: group.tagType,
                    tagValue: {in: group.values},
                },
                select: {chunkId: true},
            }),
            prisma.kBDocumentTag.findMany({
                where: {
                    tagType: group.tagType,
                    tagValue: {in: group.values},
                },
                select: {documentId: true},
            }),
        ]);

        const groupChunkIds = new Set<string>(chunkTags.map((tag) => tag.chunkId));
        const documentIds = Array.from(new Set(documentTags.map((tag) => tag.documentId)));

        if (documentIds.length > 0) {
            const documentChunks = await prisma.kBChunk.findMany({
                where: {documentId: {in: documentIds}},
                select: {id: true},
            });
            documentChunks.forEach((chunk) => groupChunkIds.add(chunk.id));
        }

        if (groupChunkIds.size === 0) {
            return [];
        }

        matchingChunkIds = matchingChunkIds
            ? intersectSets(matchingChunkIds, groupChunkIds)
            : groupChunkIds;

        if (matchingChunkIds.size === 0) {
            return [];
        }
    }

    return Array.from(matchingChunkIds ?? []);
};

export async function searchInKB(input: SearchInKBInput): Promise<KBSearchResult[]> {
    const { query, topK = 5, tagFilters } = input;

    if (!query || query.trim().length === 0) {
        throw new Error("Query is empty");
    }

    // 1) Embedding de la requête
    const queryEmbedding = await litellmClient.embed(query);

    // 2) Optionnel : filtrer les chunks par familles / sous-familles / compétences / métiers
    const allowedChunkIds = await resolveChunkIdsForTagFilters(tagFilters);
    if (allowedChunkIds && allowedChunkIds.length === 0) {
        return [];
    }

    const qdrantResults = await searchKbPoints({
        vector: queryEmbedding,
        limit: topK,
        allowedChunkIds,
    });

    if (qdrantResults === null) {
        throw new Error("Qdrant search is unavailable. KB search requires a reachable Qdrant instance.");
    }

    return qdrantResults.map((result) => {
        const payload = result.payload ?? {};
        return {
            chunkId: String(payload.chunkId ?? result.id),
            documentId: String(payload.documentId ?? ""),
            documentTitle: String(payload.documentTitle ?? ""),
            score: result.score ?? 0,
            text: String(payload.text ?? ""),
        };
    }).filter((result) => result.documentId && result.text);
}
