import {Level, QuizQuestionType} from "@prisma/client";
import type {
    CompetencyPerformanceSummary,
    GenerateQuizInput,
    LlmJobCompetency,
} from "../../../services/quiz_gen/types";
import {
    resolveDailyQuizGenerationContext,
    type DailyQuizGenerationContext,
} from "../../../services/quiz_gen/daily-quiz-generation-context";
import {litellmClient} from "../../llm/litellm-adapter";
import {
    createDailyQuizKnowledgeBaseContextCache,
    type DailyQuizKnowledgeBaseScope,
} from "./knowledgeBaseContext";
import {quizOutputSchema, type QuizOutput} from "../../schemas/quiz.schema";

const MAX_GENERATION_ATTEMPTS = 4;
const MAX_RECENT_HISTORY_ITEMS = 2;

type DailyQuizTargetReason = "weakness" | "review" | "balanced";
type QuizDifficulty = NonNullable<QuizOutput["questions"][number]["difficulty"]>;

type DailyQuizTargetCompetency = {
    competencyId: string;
    competencySlug: string;
    competencyName: string;
    competencyDescription: string | null;
    competencyFamilySlug: string;
    competencyFamilyName: string;
    recommendedDifficulty: QuizDifficulty;
    reason: DailyQuizTargetReason;
    summary: CompetencyPerformanceSummary | null;
    recentHistory: Array<{
        questionId: string;
        questionText: string;
        difficulty: Level;
        answeredCorrectly: boolean | null;
        completedAt: string | null;
    }>;
};

class DailyQuizGenerationError extends Error {}

const levelToWeight: Record<QuizDifficulty, number> = {
    EASY: 1,
    MEDIUM: 2,
    HARD: 3,
    DIFFICULT: 3,
    EXPERT: 4,
};

const normalizeDifficulty = (difficulty?: string | null): QuizDifficulty => {
    switch ((difficulty ?? "").trim().toUpperCase()) {
        case "EASY":
            return "EASY";
        case "MEDIUM":
            return "MEDIUM";
        case "HARD":
            return "HARD";
        case "DIFFICULT":
            return "DIFFICULT";
        case "EXPERT":
            return "EXPERT";
        default:
            return "MEDIUM";
    }
};

const normalizeQuestionType = (value?: string | null): QuizQuestionType => {
    switch ((value ?? "").trim().toLowerCase()) {
        case "multiple_choice":
        case "multiple-choice":
            return QuizQuestionType.multiple_choice;
        case "true_false":
        case "true-false":
            return QuizQuestionType.true_false;
        case "short_answer":
            return QuizQuestionType.short_answer;
        case "fill_in_the_blank":
        case "fill-in-the-blank":
            return QuizQuestionType.fill_in_the_blank;
        default:
            return QuizQuestionType.single_choice;
    }
};

const normalizeText = (value?: string | null) =>
    (value ?? "")
        .trim()
        .toLowerCase()
        .replace(/\s+/g, " ");

const compareNumberDesc = (left: number, right: number) => right - left;

const computeFamilyGap = (
    input: GenerateQuizInput,
    familySlug: string,
) => {
    const familySummary = input.familySummaries.find((item) => item.familySlug === familySlug);
    if (!familySummary) {
        return 0;
    }

    const target = familySummary.targetKiviatValue ?? null;
    const current = familySummary.userKiviatValue ?? null;
    if (target === null || current === null) {
        return 0;
    }

    return Math.max(0, target - current);
};

const collectRecentHistory = (
    input: GenerateQuizInput,
    competencySlug: string,
): DailyQuizTargetCompetency["recentHistory"] => {
    const history: DailyQuizTargetCompetency["recentHistory"] = [];

    for (const quiz of input.last5Quizzes) {
        for (const question of quiz.questions) {
            if (question.competencySlug !== competencySlug) {
                continue;
            }

            history.push({
                questionId: question.id,
                questionText: question.text,
                difficulty: question.level,
                answeredCorrectly: question.userAnswer?.isCorrect ?? null,
                completedAt: quiz.completedAt,
            });
        }
    }

    return history.slice(0, MAX_RECENT_HISTORY_ITEMS);
};

const computeWeaknessScore = (
    summary: CompetencyPerformanceSummary | null,
    familyGap: number,
) => {
    const successRate = summary?.successRate ?? 0.5;
    const attempts = summary?.attemptsLast5Quizzes ?? 0;
    const globalPercentage = summary?.globalStats?.percentage ?? 50;
    return ((1 - successRate) * 100)
        + (familyGap * 10)
        + Math.max(0, 5 - attempts)
        + ((100 - globalPercentage) / 10);
};

const computeStrengthScore = (
    summary: CompetencyPerformanceSummary | null,
) => {
    const successRate = summary?.successRate ?? 0.5;
    const globalPercentage = summary?.globalStats?.percentage ?? 50;
    const attempts = summary?.attemptsLast5Quizzes ?? 0;
    return (successRate * 100)
        + (globalPercentage / 10)
        + Math.min(attempts, 5);
};

const computeBalancedScore = (
    summary: CompetencyPerformanceSummary | null,
    familyGap: number,
) => {
    const successRate = summary?.successRate ?? 0.5;
    const attempts = summary?.attemptsLast5Quizzes ?? 0;
    const centeredSuccess = 1 - Math.abs(successRate - 0.55);
    return (centeredSuccess * 100)
        + (familyGap * 12)
        + Math.max(0, 3 - attempts);
};

const computeRecommendedDifficulty = (
    competency: LlmJobCompetency,
    summary: CompetencyPerformanceSummary | null,
    reason: DailyQuizTargetReason,
): QuizDifficulty => {
    const successRate = summary?.successRate ?? null;
    if (successRate === null) {
        return normalizeDifficulty(competency.level);
    }

    if (reason === "review" && successRate >= 0.85) {
        return competency.level === Level.EXPERT ? "EXPERT" : "HARD";
    }

    if (successRate < 0.35) return "EASY";
    if (successRate < 0.6) return "MEDIUM";
    if (successRate < 0.82) return "HARD";
    return competency.level === Level.EXPERT ? "EXPERT" : "HARD";
};

const pickTargetsFromRankedCandidates = (
    ranked: Array<{
        competency: LlmJobCompetency;
        summary: CompetencyPerformanceSummary | null;
        familyGap: number;
    }>,
    count: number,
    reason: DailyQuizTargetReason,
    selected: Map<string, DailyQuizTargetCompetency>,
    input: GenerateQuizInput,
) => {
    for (const candidate of ranked) {
        if (selected.size >= count) {
            break;
        }

        if (selected.has(candidate.competency.slug)) {
            continue;
        }

        selected.set(candidate.competency.slug, {
            competencyId: candidate.competency.id,
            competencySlug: candidate.competency.slug,
            competencyName: candidate.competency.name,
            competencyDescription: null,
            competencyFamilySlug: candidate.competency.familySlug,
            competencyFamilyName:
                candidate.summary?.familyName ?? candidate.competency.familySlug,
            recommendedDifficulty: computeRecommendedDifficulty(
                candidate.competency,
                candidate.summary,
                reason,
            ),
            reason,
            summary: candidate.summary,
            recentHistory: collectRecentHistory(input, candidate.competency.slug),
        });
    }
};

function selectTargetCompetencies(input: GenerateQuizInput): DailyQuizTargetCompetency[] {
    const summaryBySlug = new Map(
        input.competencySummaries.map((summary) => [summary.competencySlug, summary]),
    );

    const candidates = input.job.competencies.map((competency) => {
        const summary = summaryBySlug.get(competency.slug) ?? null;
        return {
            competency,
            summary,
            familyGap: computeFamilyGap(input, competency.familySlug),
        };
    });

    const questionCount = input.generationParameters.numberOfQuestions;
    const weakCount = Math.min(
        questionCount,
        Math.max(1, Math.round(questionCount * input.generationParameters.focusWeakCompetenciesRatio)),
    );
    const reviewCount = Math.min(
        questionCount - weakCount,
        Math.max(0, Math.round(questionCount * input.generationParameters.includeStrongForReviewRatio)),
    );

    const sortedWeak = [...candidates].sort((left, right) => {
        const weaknessDiff = compareNumberDesc(
            computeWeaknessScore(left.summary, left.familyGap),
            computeWeaknessScore(right.summary, right.familyGap),
        );
        if (weaknessDiff !== 0) {
            return weaknessDiff;
        }
        return left.competency.slug.localeCompare(right.competency.slug, "en");
    });

    const sortedStrong = [...candidates].sort((left, right) => {
        const strengthDiff = compareNumberDesc(
            computeStrengthScore(left.summary),
            computeStrengthScore(right.summary),
        );
        if (strengthDiff !== 0) {
            return strengthDiff;
        }
        return left.competency.slug.localeCompare(right.competency.slug, "en");
    });

    const sortedBalanced = [...candidates].sort((left, right) => {
        const balancedDiff = compareNumberDesc(
            computeBalancedScore(left.summary, left.familyGap),
            computeBalancedScore(right.summary, right.familyGap),
        );
        if (balancedDiff !== 0) {
            return balancedDiff;
        }
        return left.competency.slug.localeCompare(right.competency.slug, "en");
    });

    const selected = new Map<string, DailyQuizTargetCompetency>();
    pickTargetsFromRankedCandidates(sortedWeak, weakCount, "weakness", selected, input);
    pickTargetsFromRankedCandidates(
        sortedStrong,
        weakCount + reviewCount,
        "review",
        selected,
        input,
    );
    pickTargetsFromRankedCandidates(
        sortedBalanced,
        questionCount,
        "balanced",
        selected,
        input,
    );

    const targets = Array.from(selected.values()).slice(0, questionCount);
    if (targets.length !== questionCount) {
        throw new DailyQuizGenerationError(
            `Impossible de sélectionner ${questionCount} compétences cibles pour le daily quiz.`,
        );
    }

    return targets;
}

const buildKnowledgeBaseScope = (
    context: DailyQuizGenerationContext,
): DailyQuizKnowledgeBaseScope => {
    if (context.userJob.scope === "JOB" && context.userJob.job) {
        return {
            kind: "JOB",
            slug: context.userJob.job.slug,
            title: context.quizInput.job.title,
            description: context.quizInput.job.description,
        };
    }

    return {
        kind: "JOB_FAMILY",
        slug: context.quizInput.job.slug,
        title: context.quizInput.job.title,
        description: context.quizInput.job.description,
        jobSlugs: context.activeJobSlugs,
    };
};

const buildPromptPayload = async (
    context: DailyQuizGenerationContext,
    targets: DailyQuizTargetCompetency[],
) => {
    const kbScope = buildKnowledgeBaseScope(context);
    const kbContextCache = createDailyQuizKnowledgeBaseContextCache();

    const targetPayload = await Promise.all(targets.map(async (target) => ({
        competencySlug: target.competencySlug,
        competencyName: target.competencyName,
        competencyFamilySlug: target.competencyFamilySlug,
        competencyFamilyName: target.competencyFamilyName,
        reason: target.reason,
        recommendedDifficulty: target.recommendedDifficulty,
        recentHistory: target.recentHistory,
        performanceSummary: target.summary
            ? {
                attemptsLast5Quizzes: target.summary.attemptsLast5Quizzes,
                correctCount: target.summary.correctCount,
                wrongCount: target.summary.wrongCount,
                successRate: target.summary.successRate,
                avgTimeToAnswer: target.summary.avgTimeToAnswer,
                globalStats: target.summary.globalStats ?? null,
            }
            : null,
        knowledgeBaseContext: await kbContextCache.get(kbScope, {
            competencySlug: target.competencySlug,
            competencyName: target.competencyName,
            competencyDescription: target.competencyDescription,
            competencyFamilySlug: target.competencyFamilySlug,
        }),
    })));

    return {
        languageCode: context.languageCode,
        quizScope: {
            kind: context.userJob.scope,
            id: context.quizInput.job.id,
            slug: context.quizInput.job.slug,
            title: context.quizInput.job.title,
            description: context.quizInput.job.description,
            activeJobSlugs: context.activeJobSlugs,
        },
        user: {
            leagueTier: context.quizInput.user.leagueTier,
            leaguePoints: context.quizInput.user.leaguePoints,
            winningStreak: context.quizInput.user.winningStreak,
        },
        generationParameters: {
            ...context.generationParameters,
            allowedQuestionTypes: [...context.generationParameters.allowedQuestionTypes],
        },
        weakestFamilies: context.quizInput.familySummaries
            .map((family) => ({
                familySlug: family.familySlug,
                familyName: family.familyName,
                userKiviatValue: family.userKiviatValue,
                targetKiviatValue: family.targetKiviatValue,
                successRateLast5Quizzes: family.successRateLast5Quizzes,
            }))
            .sort((left, right) => {
                const leftGap =
                    (left.targetKiviatValue ?? left.userKiviatValue ?? 0)
                    - (left.userKiviatValue ?? 0);
                const rightGap =
                    (right.targetKiviatValue ?? right.userKiviatValue ?? 0)
                    - (right.userKiviatValue ?? 0);
                return rightGap - leftGap;
            })
            .slice(0, 5),
        recentQuizzes: context.quizInput.last5Quizzes.map((quiz) => ({
            userQuizId: quiz.userQuizId,
            type: quiz.type,
            percentage: quiz.percentage,
            completedAt: quiz.completedAt,
            questions: quiz.questions
                .filter((question) =>
                    targets.some((target) => target.competencySlug === question.competencySlug),
                )
                .map((question) => ({
                    id: question.id,
                    competencySlug: question.competencySlug,
                    difficulty: question.level,
                    text: question.text,
                    answeredCorrectly: question.userAnswer?.isCorrect ?? null,
                })),
        })),
        targets: targetPayload,
    };
};

const buildSystemPrompt = (context: DailyQuizGenerationContext) => `
Tu es un agent MCI spécialisé dans les daily quizzes adaptatifs.
Tu produis uniquement un JSON strictement conforme au schéma demandé.

Contraintes non négociables :
- Langue de sortie obligatoire : ${context.languageCode}.
- Génère exactement ${context.generationParameters.numberOfQuestions} questions.
- Génère exactement 1 question par compétence cible fournie.
- N'utilise jamais de competencySlug hors de la liste cible.
- Respecte uniquement les types de questions autorisés : ${context.generationParameters.allowedQuestionTypes.join(", ")}.
- Pour chaque question single_choice :
  - 4 réponses exactement
  - 1 seule réponse correcte
  - réponses courtes, plausibles et sans ambiguïté
- Pas de doublon de question ni de paraphrase évidente d'une question récente.
- Le quiz doit être cohérent avec le contexte métier et les extraits KB lorsqu'ils sont disponibles.
`.trim();

const buildUserPrompt = (
    payload: Awaited<ReturnType<typeof buildPromptPayload>>,
    retryReason?: string,
) => {
    const reminders = [
        "Titre et description courts, utiles, sans blabla.",
        "Chaque question doit rester autonome et directement exploitable dans l'app.",
        "Préfère des formulations concrètes, contextualisées et pédagogiques.",
        "Si le grounding KB est absent pour une compétence, reste prudent et générique.",
    ];

    if (retryReason) {
        reminders.unshift(`La tentative précédente est invalide: ${retryReason}`);
    }

    return [
        "Génère le daily quiz adaptatif à partir du contexte ci-dessous.",
        "PROMPT_CONTEXT_JSON_START",
        JSON.stringify(payload, null, 2),
        "PROMPT_CONTEXT_JSON_END",
        "Rappels finaux:",
        ...reminders.map((line) => `- ${line}`),
    ].join("\n");
};

const validateSingleChoiceQuestion = (
    question: QuizOutput["questions"][number],
    questionIndex: number,
) => {
    if (question.responses.length !== 4) {
        throw new DailyQuizGenerationError(
            `La question ${questionIndex + 1} doit contenir exactement 4 réponses.`,
        );
    }

    const correctResponses = question.responses.filter((response) => response.isCorrect);
    if (correctResponses.length !== 1) {
        throw new DailyQuizGenerationError(
            `La question ${questionIndex + 1} doit contenir exactement 1 bonne réponse.`,
        );
    }

    const normalizedResponses = question.responses.map((response) => normalizeText(response.text));
    if (new Set(normalizedResponses).size !== normalizedResponses.length) {
        throw new DailyQuizGenerationError(
            `La question ${questionIndex + 1} contient des réponses dupliquées.`,
        );
    }

    if (typeof question.correctIndex === "number") {
        const matches = question.responses.some((response, index) =>
            (response.index ?? index) === question.correctIndex && response.isCorrect,
        );
        if (!matches) {
            throw new DailyQuizGenerationError(
                `La question ${questionIndex + 1} expose un correctIndex incohérent.`,
            );
        }
    }
};

function validateGeneratedDailyQuiz(args: {
    generatedQuiz: QuizOutput;
    input: GenerateQuizInput;
    targets: DailyQuizTargetCompetency[];
}) {
    const {generatedQuiz, input, targets} = args;
    const expectedQuestionCount = input.generationParameters.numberOfQuestions;
    if (generatedQuiz.questions.length !== expectedQuestionCount) {
        throw new DailyQuizGenerationError(
            `Le daily quiz doit contenir exactement ${expectedQuestionCount} questions.`,
        );
    }

    const allowedQuestionTypes = new Set(input.generationParameters.allowedQuestionTypes);
    const targetSlugs = new Set(targets.map((target) => target.competencySlug));
    const seenSlugs = new Set<string>();
    const seenQuestionTexts = new Set<string>();

    generatedQuiz.questions.forEach((question, index) => {
        const competencySlug = question.competencySlug.trim();
        if (!targetSlugs.has(competencySlug)) {
            throw new DailyQuizGenerationError(
                `La question ${index + 1} cible une compétence hors scope: "${competencySlug}".`,
            );
        }

        if (seenSlugs.has(competencySlug)) {
            throw new DailyQuizGenerationError(
                `La compétence "${competencySlug}" est utilisée plusieurs fois.`,
            );
        }
        seenSlugs.add(competencySlug);

        const normalizedQuestionText = normalizeText(question.text);
        if (!normalizedQuestionText || normalizedQuestionText.length < 12) {
            throw new DailyQuizGenerationError(
                `La question ${index + 1} est vide ou trop courte.`,
            );
        }

        if (seenQuestionTexts.has(normalizedQuestionText)) {
            throw new DailyQuizGenerationError(
                `Le daily quiz contient des questions dupliquées.`,
            );
        }
        seenQuestionTexts.add(normalizedQuestionText);

        const resolvedType = normalizeQuestionType(question.type);
        if (!allowedQuestionTypes.has(resolvedType)) {
            throw new DailyQuizGenerationError(
                `Le type de question "${resolvedType}" n'est pas autorisé.`,
            );
        }

        if (resolvedType === QuizQuestionType.single_choice) {
            validateSingleChoiceQuestion(question, index);
        }
    });

    const missingSlugs = targets
        .map((target) => target.competencySlug)
        .filter((slug) => !seenSlugs.has(slug));
    if (missingSlugs.length > 0) {
        throw new DailyQuizGenerationError(
            `Le daily quiz ne couvre pas toutes les compétences cibles: ${missingSlugs.join(", ")}.`,
        );
    }
}

function normalizeGeneratedQuiz(
    generatedQuiz: QuizOutput,
    targets: DailyQuizTargetCompetency[],
    input: GenerateQuizInput,
): QuizOutput {
    const targetBySlug = new Map(
        targets.map((target) => [target.competencySlug, target]),
    );
    const defaultQuestionType = input.generationParameters.allowedQuestionTypes[0]
        ?? QuizQuestionType.single_choice;

    const questions = generatedQuiz.questions.map((question, questionIndex) => {
        const target = targetBySlug.get(question.competencySlug);
        const difficulty = normalizeDifficulty(question.difficulty ?? target?.recommendedDifficulty);
        return {
            ...question,
            index: question.index ?? questionIndex,
            type: normalizeQuestionType(question.type ?? defaultQuestionType),
            difficulty,
            timeLimitInSeconds: question.timeLimitInSeconds ?? 30,
            points: question.points ?? 1,
            responses: question.responses.map((response, responseIndex) => ({
                ...response,
                index: response.index ?? responseIndex,
            })),
        };
    });

    const averageDifficultyWeight = questions.length === 0
        ? levelToWeight["MEDIUM"]
        : questions.reduce(
            (sum, question) => sum + levelToWeight[normalizeDifficulty(question.difficulty)],
            0,
        ) / questions.length;

    const inferredLevel: QuizDifficulty =
        averageDifficultyWeight < 1.5
            ? "EASY"
            : averageDifficultyWeight < 2.5
                ? "MEDIUM"
                : averageDifficultyWeight < 3.5
                    ? "HARD"
                    : "EXPERT";

    return {
        ...generatedQuiz,
        level: normalizeDifficulty(generatedQuiz.level ?? inferredLevel),
        questions,
    };
}

export async function generateDailyQuizFromContext(
    context: DailyQuizGenerationContext,
): Promise<QuizOutput> {
    const targets = selectTargetCompetencies(context.quizInput);
    const promptPayload = await buildPromptPayload(context, targets);
    const systemPrompt = buildSystemPrompt(context);
    let lastError: unknown;

    for (let attempt = 1; attempt <= MAX_GENERATION_ATTEMPTS; attempt += 1) {
        try {
            const generatedQuiz = await litellmClient.chatStructured(
                [
                    {role: "system", content: systemPrompt},
                    {
                        role: "user",
                        content: buildUserPrompt(
                            promptPayload,
                            attempt > 1 && lastError instanceof Error
                                ? lastError.message
                                : undefined,
                        ),
                    },
                ],
                quizOutputSchema,
                {
                    model: process.env.LITELLM_CHAT_MODEL ?? process.env.OPENAI_MODEL,
                    temperature: 0.25,
                    maxTokens: 2800,
                },
            );

            validateGeneratedDailyQuiz({
                generatedQuiz,
                input: context.quizInput,
                targets,
            });

            return normalizeGeneratedQuiz(generatedQuiz, targets, context.quizInput);
        } catch (error) {
            lastError = error;
            if (attempt >= MAX_GENERATION_ATTEMPTS) {
                throw error;
            }

            console.warn(
                `[daily-quiz-agent] invalid generation attempt ${attempt}/${MAX_GENERATION_ATTEMPTS}`,
                error,
            );
        }
    }

    throw lastError instanceof Error
        ? lastError
        : new Error("Daily quiz generation failed.");
}

export async function generateDailyQuizForUserJobJob(params: {
    userId: string;
    userJobId: string;
    jobId?: string;
}): Promise<QuizOutput> {
    const context = await resolveDailyQuizGenerationContext(params);
    return generateDailyQuizFromContext(context);
}

export const generateDailyQuizForUserJob = generateDailyQuizForUserJobJob;
