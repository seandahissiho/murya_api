import "dotenv/config";
import {
    buildAllPositioningQuizzes,
} from "./buildAllPositioningQuizzesForJob";
import {
    LoadedPositioningScope,
    PositioningGenerationScope,
    PositioningQuizImportPayloadDto,
    PositioningQuizzesResult,
} from "./types";

const API_BASE_URL = process.env.API_BASE_URL!;
const API_KEY_HEADER_NAME = "x-api-key";
const API_KEY_VALUE = process.env.MURYA_API_KEY ?? "";

export interface PersistResult {
    title: string;
    slug: string;
    quizzesCount: number;
    status: number;
    ok: boolean;
    url: string;
}

export function toPositioningQuizImportPayload(
    result: PositioningQuizzesResult,
): PositioningQuizImportPayloadDto {
    return {
        title: result.title,
        slug: result.slug,
        quizzes: result.quizzes.map((quiz) => ({
            index: quiz.index,
            title: quiz.title,
            description: quiz.description,
            questions: quiz.questions.map((question, questionIndex) => ({
                index: questionIndex,
                text: question.text,
                competencySlug: question.competencySlug,
                difficulty: question.difficulty,
                timeLimitInSeconds: question.timeLimitInSeconds,
                points: question.points,
                mediaUrl: question.mediaUrl,
                metadata: question.metadata,
                responses: question.responses.map((response, responseIndex) => ({
                    index: responseIndex,
                    text: response.text,
                    isCorrect: response.isCorrect,
                    metadata: response.metadata,
                })),
            })),
        })),
    };
}

function resolvePersistenceUrl(scope: PositioningGenerationScope): string {
    if (scope.kind === "JOB") {
        return `${API_BASE_URL}/jobs/${encodeURIComponent(scope.slug)}/positioning-quizzes`;
    }

    return `${API_BASE_URL}/jobFamilies/${encodeURIComponent(scope.slug)}/positioning-quizzes`;
}

export async function persistPositioningQuizzes(
    scope: PositioningGenerationScope,
    preloadedScope?: LoadedPositioningScope,
): Promise<PersistResult> {
    const result = await buildAllPositioningQuizzes(scope, preloadedScope);
    const payload = toPositioningQuizImportPayload(result);
    const url = resolvePersistenceUrl(scope);

    const response = await fetch(url, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            ...(API_KEY_VALUE ? { [API_KEY_HEADER_NAME]: API_KEY_VALUE } : {}),
        },
        body: JSON.stringify(payload),
    });

    if (!response.ok) {
        const responseText = await response.text().catch(() => "");
        throw new Error(
            `Failed to persist positioning quizzes for ${scope.kind} "${scope.slug}" (status=${response.status})${responseText ? `: ${responseText}` : ""}`,
        );
    }

    return {
        title: result.title,
        slug: result.slug,
        quizzesCount: result.quizzes.length,
        status: response.status,
        ok: response.ok,
        url,
    };
}

export async function persistPositioningQuizzesForJob(
    slug: string,
    preloadedScope?: LoadedPositioningScope,
): Promise<PersistResult> {
    return persistPositioningQuizzes(
        { kind: "JOB", slug },
        preloadedScope,
    );
}

export async function persistPositioningQuizzesForJobFamily(
    slug: string,
    preloadedScope?: LoadedPositioningScope,
): Promise<PersistResult> {
    return persistPositioningQuizzes(
        { kind: "JOB_FAMILY", slug },
        preloadedScope,
    );
}
