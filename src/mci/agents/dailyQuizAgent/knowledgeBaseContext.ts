import {
    getChunksByJobAndCompetency,
    getChunksByJobsAndCompetency,
    KBTaggedChunk,
} from "../../kb/getChunksByTags";
import {searchInKB} from "../../kb/searchInKB";

const KB_CHUNK_LIMIT = 3;
const KB_EXCERPT_LENGTH = 500;
const ENABLE_SEMANTIC_KB_FALLBACK = (process.env.DAILY_QUIZ_ENABLE_KB_SEMANTIC_SEARCH ?? "false")
    .trim()
    .toLowerCase() === "true";

export type DailyQuizKnowledgeBaseScope =
    | {
        kind: "JOB";
        slug: string;
        title: string;
        description: string | null;
    }
    | {
        kind: "JOB_FAMILY";
        slug: string;
        title: string;
        description: string | null;
        jobSlugs: string[];
    };

export type DailyQuizKnowledgeBaseTarget = {
    competencySlug: string;
    competencyName: string;
    competencyDescription: string | null;
    competencyFamilySlug: string;
};

function formatChunks(chunks: KBTaggedChunk[]) {
    if (chunks.length === 0) {
        return "(Aucun extrait KB spécifique trouvé pour cette compétence.)";
    }

    return chunks.map((chunk, index) => {
        const excerpt =
            chunk.text.length > KB_EXCERPT_LENGTH
                ? `${chunk.text.slice(0, KB_EXCERPT_LENGTH)}...`
                : chunk.text;

        return [
            `# Extrait ${index + 1}`,
            `Document: ${chunk.documentTitle}`,
            "",
            excerpt,
        ].join("\n");
    }).join("\n\n-----------------------------\n\n");
}

function buildSearchQuery(
    scope: DailyQuizKnowledgeBaseScope,
    target: DailyQuizKnowledgeBaseTarget,
) {
    if (scope.kind === "JOB") {
        return `Contexte métier pour ${scope.title}, compétence ${target.competencyName} (${target.competencySlug}): ${target.competencyDescription ?? "description indisponible"}`;
    }

    return `Contexte métier pour la famille ${scope.title}, compétence ${target.competencyName} (${target.competencySlug}): ${target.competencyDescription ?? "description indisponible"}`;
}

async function loadKnowledgeBaseContext(
    scope: DailyQuizKnowledgeBaseScope,
    target: DailyQuizKnowledgeBaseTarget,
): Promise<string> {
    const directChunks =
        scope.kind === "JOB"
            ? await getChunksByJobAndCompetency(
                scope.slug,
                target.competencySlug,
                KB_CHUNK_LIMIT,
            )
            : await getChunksByJobsAndCompetency(
                scope.jobSlugs,
                target.competencySlug,
                KB_CHUNK_LIMIT,
            );

    if (directChunks.length > 0) {
        return formatChunks(directChunks);
    }

    if (!ENABLE_SEMANTIC_KB_FALLBACK) {
        return "(Aucun extrait KB spécifique trouvé pour cette compétence.)";
    }

    try {
        const searchResults = await searchInKB({
            query: buildSearchQuery(scope, target),
            topK: KB_CHUNK_LIMIT,
            tagFilters: {
                jobs: scope.kind === "JOB" ? [scope.slug] : scope.jobSlugs,
                competencies: [target.competencySlug],
                competencyFamilies: [target.competencyFamilySlug],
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
                    jobTags: scope.kind === "JOB" ? [scope.slug] : scope.jobSlugs,
                    competencyTags: [target.competencySlug],
                    competencySubfamilyTags: [],
                    competencyFamilyTags: [target.competencyFamilySlug],
                },
            })),
        );
    } catch (error) {
        console.warn(
            `[daily-quiz-agent] KB grounding unavailable for competency "${target.competencySlug}"`,
            error,
        );
        return "(Grounding KB indisponible pour cette compétence, utilise la connaissance métier générale de manière prudente.)";
    }
}

export function createDailyQuizKnowledgeBaseContextCache() {
    const cache = new Map<string, Promise<string>>();

    return {
        get(
            scope: DailyQuizKnowledgeBaseScope,
            target: DailyQuizKnowledgeBaseTarget,
        ): Promise<string> {
            const cacheKey = [scope.kind, scope.slug, target.competencySlug].join(":");
            const existing = cache.get(cacheKey);
            if (existing) {
                return existing;
            }

            const value = loadKnowledgeBaseContext(scope, target);
            cache.set(cacheKey, value);
            return value;
        },
    };
}
