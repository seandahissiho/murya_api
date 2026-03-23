import {
    getChunksByJobAndCompetency,
    getChunksByJobsAndCompetency,
    KBTaggedChunk,
} from "../../kb/getChunksByTags";
import { searchInKB } from "../../kb/searchInKB";
import {
    LoadedPositioningScope,
    PositioningScopeCompetency,
} from "./types";

const KB_CHUNK_LIMIT = 8;

function formatChunks(chunks: KBTaggedChunk[]): string {
    if (chunks.length === 0) {
        return "(Aucun contexte spécifique n'est disponible, base-toi sur la connaissance métier générale.)";
    }

    return chunks
        .map((chunk, index) => {
            const excerpt =
                chunk.text.length > 900 ? `${chunk.text.slice(0, 900)}...` : chunk.text;

            return [
                `# Passage ${index + 1}`,
                `Document: ${chunk.documentTitle}`,
                "",
                excerpt,
            ].join("\n");
        })
        .join("\n\n-----------------------------\n\n");
}

function buildSearchQuery(
    scope: LoadedPositioningScope,
    competency: PositioningScopeCompetency,
): string {
    if (scope.kind === "JOB") {
        return `Contexte métier pour ${scope.title}, compétence ${competency.name} (${competency.slug}): ${competency.description}`;
    }

    return `Contexte métier pour la famille ${scope.title}, compétence ${competency.name} (${competency.slug}): ${competency.description}`;
}

async function loadKnowledgeBaseContext(
    scope: LoadedPositioningScope,
    competency: PositioningScopeCompetency,
): Promise<string> {
    const directChunks =
        scope.kind === "JOB"
            ? await getChunksByJobAndCompetency(scope.slug, competency.slug, KB_CHUNK_LIMIT)
            : await getChunksByJobsAndCompetency(
                scope.jobs.map((job) => job.slug),
                competency.slug,
                KB_CHUNK_LIMIT,
            );

    if (directChunks.length > 0) {
        return formatChunks(directChunks);
    }

    const searchResults = await searchInKB({
        query: buildSearchQuery(scope, competency),
        topK: KB_CHUNK_LIMIT,
        tagFilters: {
            jobs:
                scope.kind === "JOB"
                    ? [scope.slug]
                    : scope.jobs.map((job) => job.slug),
            competencies: [competency.slug],
            competencyFamilies: competency.sourceFamilySlugs,
        },
    });

    return formatChunks(
        searchResults.map((result, index) => ({
            chunkId: result.chunkId,
            documentId: result.documentId,
            documentTitle: result.documentTitle,
            indexInDoc: index,
            text: result.text,
            tags: {
                jobTags:
                    scope.kind === "JOB"
                        ? [scope.slug]
                        : scope.jobs.map((job) => job.slug),
                competencyTags: [competency.slug],
                competencySubfamilyTags: [],
                competencyFamilyTags: competency.sourceFamilySlugs,
            },
        })),
    );
}

export function createKnowledgeBaseContextCache() {
    const cache = new Map<string, Promise<string>>();

    return {
        get(
            scope: LoadedPositioningScope,
            competency: PositioningScopeCompetency,
        ): Promise<string> {
            const cacheKey = [scope.kind, scope.slug, competency.slug].join(":");
            const existing = cache.get(cacheKey);
            if (existing) {
                return existing;
            }

            const value = loadKnowledgeBaseContext(scope, competency);
            cache.set(cacheKey, value);
            return value;
        },
    };
}
