import { PositioningDifficulty } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import {
    DIFFICULTY_ORDER,
    DIFFICULTY_POINTS,
} from "./difficulty";
import {
    loadPositioningScope,
    validateLoadedPositioningScope,
} from "./jobRepo";
import { createKnowledgeBaseContextCache } from "./knowledgeBaseContext";
import { generateQuestionsForSingleCompetency } from "./generateQuestionsForSingleCompetency";
import { generateResponsesForCompetency } from "./generateResponsesForQuestion";
import {
    CompetencyQuestionSet,
    LoadedPositioningScope,
    PositioningGenerationScope,
    PositioningQuestionBank,
    QuestionCore,
    QuestionWithResponses,
} from "./types";

const MAX_GENERATION_CONCURRENCY = 3;
const SHOULD_PERSIST_POSITIONING_BANK =
    (process.env.PERSIST_POSITIONING_BANK ?? "false").toLowerCase() === "true";

function buildQuestionId(competencyIndex: number, difficultyIndex: number): string {
    return `q_${String(competencyIndex * DIFFICULTY_ORDER.length + difficultyIndex + 1).padStart(4, "0")}`;
}

async function mapWithConcurrencyLimit<T, TResult>(
    items: T[],
    limit: number,
    mapper: (item: T, index: number) => Promise<TResult>,
): Promise<TResult[]> {
    const results = new Array<TResult>(items.length);
    let cursor = 0;

    await Promise.all(
        Array.from({ length: Math.min(limit, items.length) }, async () => {
            while (true) {
                const currentIndex = cursor;
                cursor += 1;
                if (currentIndex >= items.length) {
                    return;
                }

                results[currentIndex] = await mapper(items[currentIndex], currentIndex);
            }
        }),
    );

    return results;
}

function validateQuestionSet(
    scopeSlug: string,
    questionSet: CompetencyQuestionSet,
): void {
    if (questionSet.questions.length !== 4) {
        throw new Error(
            `Competency "${questionSet.competency.slug}" for scope "${scopeSlug}" must have exactly 4 questions`,
        );
    }

    const seenDifficulties = new Set<string>();
    for (const question of questionSet.questions) {
        if (seenDifficulties.has(question.difficulty)) {
            throw new Error(
                `Competency "${questionSet.competency.slug}" for scope "${scopeSlug}" contains duplicate difficulty "${question.difficulty}"`,
            );
        }
        seenDifficulties.add(question.difficulty);

        if (question.responses.length !== 4) {
            throw new Error(
                `Question "${question.id}" must contain exactly 4 responses`,
            );
        }

        const correctCount = question.responses.filter((response) => response.isCorrect).length;
        if (correctCount !== 1) {
            throw new Error(
                `Question "${question.id}" must contain exactly 1 correct response`,
            );
        }
    }

    for (const difficulty of DIFFICULTY_ORDER) {
        if (!seenDifficulties.has(difficulty)) {
            throw new Error(
                `Competency "${questionSet.competency.slug}" for scope "${scopeSlug}" is missing difficulty "${difficulty}"`,
            );
        }
    }
}

export function validateQuestionBankInvariants(
    bank: PositioningQuestionBank,
    expectedCompetencySlugs: string[],
) {
    if (bank.competencies.length !== expectedCompetencySlugs.length) {
        throw new Error(
            `Question bank for scope "${bank.slug}" must contain ${expectedCompetencySlugs.length} competencies (found ${bank.competencies.length})`,
        );
    }

    const expectedSlugSet = new Set(expectedCompetencySlugs);
    const seenCompetencySlugs = new Set<string>();
    const seenQuestionIds = new Set<string>();

    for (const questionSet of bank.competencies) {
        if (!expectedSlugSet.has(questionSet.competency.slug)) {
            throw new Error(
                `Question bank for scope "${bank.slug}" contains unexpected competency "${questionSet.competency.slug}"`,
            );
        }
        if (seenCompetencySlugs.has(questionSet.competency.slug)) {
            throw new Error(
                `Question bank for scope "${bank.slug}" contains duplicate competency "${questionSet.competency.slug}"`,
            );
        }
        seenCompetencySlugs.add(questionSet.competency.slug);

        validateQuestionSet(bank.slug, questionSet);

        questionSet.questions.forEach((question) => {
            if (seenQuestionIds.has(question.id)) {
                throw new Error(
                    `Question bank for scope "${bank.slug}" contains duplicate question id "${question.id}"`,
                );
            }
            seenQuestionIds.add(question.id);
        });
    }
}

async function persistQuestionBank(bank: PositioningQuestionBank): Promise<void> {
    if (!SHOULD_PERSIST_POSITIONING_BANK || bank.scope.kind !== "JOB") {
        return;
    }

    await prisma.$transaction(async (tx) => {
        await tx.positioningResponse.deleteMany({
            where: { question: { jobSlug: bank.slug } },
        });
        await tx.positioningQuestion.deleteMany({
            where: { jobSlug: bank.slug },
        });

        for (const questionSet of bank.competencies) {
            for (const question of questionSet.questions) {
                await tx.positioningQuestion.create({
                    data: {
                        id: question.id,
                        jobSlug: bank.slug,
                        jobTitle: bank.title,
                        competencySlug: question.competencySlug,
                        difficulty: question.difficulty as PositioningDifficulty,
                        text: question.text,
                        timeLimitInSeconds: question.timeLimitInSeconds,
                        points: question.points,
                        mediaUrl: question.mediaUrl,
                        metadata: question.metadata ?? undefined,
                        responses: {
                            create: question.responses.map((response) => ({
                                text: response.text,
                                isCorrect: response.isCorrect,
                                metadata: response.metadata ?? undefined,
                            })),
                        },
                    },
                });
            }
        }
    });
}

function buildQuestionCores(input: {
    competencyIndex: number;
    competencySlug: string;
    generatedQuestions: Awaited<ReturnType<typeof generateQuestionsForSingleCompetency>>;
}): QuestionCore[] {
    const { competencyIndex, competencySlug, generatedQuestions } = input;
    const byDifficulty = new Map(
        generatedQuestions.map((question) => [question.difficulty, question]),
    );

    if (generatedQuestions.length !== 4 || byDifficulty.size !== 4) {
        throw new Error(
            `Competency "${competencySlug}" must return exactly 4 valid question variants`,
        );
    }

    return DIFFICULTY_ORDER.map((difficulty, difficultyIndex) => {
        const question = byDifficulty.get(difficulty);
        if (!question) {
            throw new Error(
                `Competency "${competencySlug}" is missing generated question for difficulty "${difficulty}"`,
            );
        }

        return {
            id: buildQuestionId(competencyIndex, difficultyIndex),
            text: question.text,
            competencySlug: question.competencySlug,
            difficulty: question.difficulty,
            timeLimitInSeconds: question.timeLimitInSeconds,
        };
    });
}

function buildQuestionSet(input: {
    competency: LoadedPositioningScope["competencies"][number];
    questionCores: QuestionCore[];
    responsesByQuestionId: Map<string, QuestionWithResponses["responses"]>;
}): CompetencyQuestionSet {
    const questions: QuestionWithResponses[] = input.questionCores.map((question) => {
        const responses = input.responsesByQuestionId.get(question.id);
        if (!responses) {
            throw new Error(
                `No response batch generated for question "${question.id}"`,
            );
        }

        return {
            ...question,
            points: DIFFICULTY_POINTS[question.difficulty],
            mediaUrl: null,
            metadata: null,
            responses,
        };
    });

    return {
        competency: input.competency,
        questions,
    };
}

function resolveCompetencyOrder(scope: LoadedPositioningScope) {
    if (scope.kind === "JOB") {
        return scope.families.flatMap((family) => family.competencies);
    }

    return scope.competencies;
}

export async function buildQuestionBank(
    scope: PositioningGenerationScope,
    preloadedScope?: LoadedPositioningScope,
): Promise<PositioningQuestionBank> {
    const loadedScope = validateLoadedPositioningScope(
        preloadedScope ?? await loadPositioningScope(scope),
    );
    const orderedCompetencies = resolveCompetencyOrder(loadedScope);
    const kbContextCache = createKnowledgeBaseContextCache();

    const competencies = await mapWithConcurrencyLimit(
        orderedCompetencies,
        MAX_GENERATION_CONCURRENCY,
        async (competency, competencyIndex) => {
            const kbContext = await kbContextCache.get(loadedScope, competency);
            const generatedQuestions = await generateQuestionsForSingleCompetency({
                scope: loadedScope,
                competency,
                kbContext,
            });
            const questionCores = buildQuestionCores({
                competencyIndex,
                competencySlug: competency.slug,
                generatedQuestions,
            });
            const responsesByQuestionId = await generateResponsesForCompetency({
                scope: loadedScope,
                competency,
                questions: questionCores,
                kbContext,
            });

            return buildQuestionSet({
                competency,
                questionCores,
                responsesByQuestionId,
            });
        },
    );

    const bank: PositioningQuestionBank = {
        scope,
        title: loadedScope.title,
        slug: loadedScope.slug,
        competencies,
    };

    validateQuestionBankInvariants(
        bank,
        orderedCompetencies.map((competency) => competency.slug),
    );

    await persistQuestionBank(bank);

    return bank;
}

export async function buildQuestionBankJson(
    scopeOrSlug: PositioningGenerationScope | string,
    preloadedScope?: LoadedPositioningScope,
): Promise<PositioningQuestionBank> {
    const scope =
        typeof scopeOrSlug === "string"
            ? { kind: "JOB" as const, slug: scopeOrSlug }
            : scopeOrSlug;

    return buildQuestionBank(scope, preloadedScope);
}
