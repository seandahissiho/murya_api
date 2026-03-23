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
import {type QuizOutput} from "../../schemas/quiz.schema";
import {z} from "zod";

const MAX_GENERATION_ATTEMPTS = 4;
const MAX_RECENT_HISTORY_ITEMS = 2;
const SINGLE_QUESTION_ATTEMPT_TIMEOUT_MS = Number.parseInt(
    process.env.DAILY_QUIZ_QUESTION_TIMEOUT_MS ?? "4000",
    10,
);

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

const singleDailyQuestionSchema = z.object({
    question: z.object({
        text: z.string().min(1),
        competencySlug: z.string().min(1),
        difficulty: z.enum(["EASY", "MEDIUM", "HARD", "DIFFICULT", "EXPERT"]).optional(),
        type: z.enum([
            "single_choice",
            "multiple_choice",
            "true_false",
            "short_answer",
            "fill_in_the_blank",
        ]).optional(),
        timeLimitInSeconds: z.number().int().positive().optional(),
        points: z.number().int().positive().optional(),
        mediaUrl: z.string().nullable().optional(),
        metadata: z.unknown().nullable().optional(),
        index: z.number().int().nonnegative().optional(),
        correctIndex: z.number().int().nonnegative().optional(),
        explanation: z.string().min(1).optional(),
        responses: z.array(z.object({
            text: z.string().min(1),
            isCorrect: z.boolean(),
            index: z.number().int().nonnegative().optional(),
            metadata: z.unknown().nullable().optional(),
            explanation: z.string().min(1).optional(),
        })).min(2),
    }),
});

const isTemplateFallbackEligible = (error: unknown) => {
    if (error instanceof DailyQuizGenerationError) {
        return false;
    }

    if (!(error instanceof Error)) {
        return true;
    }

    const message = error.message.toLowerCase();
    return [
        "timed out",
        "timeout",
        "network",
        "fetch failed",
        "service unavailable",
        "temporarily unavailable",
        "rate limit",
        "429",
        "502",
        "503",
        "500",
        "overloaded",
    ].some((token) => message.includes(token));
};

const isStructuredOutputFallbackEligible = (error: unknown) => {
    if (!(error instanceof Error)) {
        return false;
    }

    if (error.name === "ZodError" || error instanceof SyntaxError) {
        return true;
    }

    const message = error.message.toLowerCase();
    return [
        "invalid json",
        "unexpected end of json input",
        "unterminated string",
        "empty structured response",
        "invalid input: expected",
    ].some((token) => message.includes(token));
};

const withQuestionAttemptTimeout = async <T>(task: Promise<T>): Promise<T> => {
    let timeoutId: NodeJS.Timeout | undefined;

    try {
        return await Promise.race([
            task,
            new Promise<T>((_, reject) => {
                timeoutId = setTimeout(() => {
                    const error = new Error(
                        `Daily question generation timed out after ${SINGLE_QUESTION_ATTEMPT_TIMEOUT_MS}ms`,
                    );
                    error.name = "DailyQuizQuestionTimeoutError";
                    reject(error);
                }, SINGLE_QUESTION_ATTEMPT_TIMEOUT_MS);
            }),
        ]);
    } finally {
        if (timeoutId) {
            clearTimeout(timeoutId);
        }
    }
};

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

type DailyQuizPromptPayload = Awaited<ReturnType<typeof buildPromptPayload>>;
type DailyQuizPromptTarget = DailyQuizPromptPayload["targets"][number];

const buildSingleQuestionPromptPayload = (
    payload: DailyQuizPromptPayload,
    target: DailyQuizPromptTarget,
) => ({
    languageCode: payload.languageCode,
    quizScope: payload.quizScope,
    user: payload.user,
    generationParameters: {
        ...payload.generationParameters,
        numberOfQuestions: 1,
    },
    weakestFamilies: payload.weakestFamilies.slice(0, 3),
    recentQuizzes: payload.recentQuizzes
        .map((quiz) => ({
            ...quiz,
            questions: quiz.questions.filter((question) => question.competencySlug === target.competencySlug),
        }))
        .filter((quiz) => quiz.questions.length > 0),
    target,
});

const buildSingleQuestionSystemPrompt = (
    context: DailyQuizGenerationContext,
    target: DailyQuizPromptTarget,
) => `
Tu es un agent MCI spécialisé dans les daily quizzes adaptatifs.
Tu produis uniquement un JSON strictement conforme au schéma demandé.

Contraintes non négociables :
- Langue de sortie obligatoire : ${context.languageCode}.
- Génère exactement 1 question.
- La question doit cibler uniquement la compétence "${target.competencySlug}".
- Le champ competencySlug doit être exactement "${target.competencySlug}".
- Respecte uniquement les types de questions autorisés : ${context.generationParameters.allowedQuestionTypes.join(", ")}.
- Pour une question single_choice :
  - 4 réponses exactement
  - 1 seule réponse correcte
  - réponses courtes, plausibles et sans ambiguïté
- Pas de paraphrase évidente d'une question récente.
- Si le grounding KB est indisponible, reste prudent, concret et correct métier.
`.trim();

const buildSingleQuestionUserPrompt = (
    payload: ReturnType<typeof buildSingleQuestionPromptPayload>,
    retryReason?: string,
) => {
    const reminders = [
        "La question doit rester autonome et directement exploitable dans l'app.",
        "Préfère des formulations concrètes, contextualisées et pédagogiques.",
        "Le competencySlug doit correspondre exactement à la cible fournie.",
        "Si le grounding KB est absent, reste prudent et générique.",
    ];

    if (retryReason) {
        reminders.unshift(`La tentative précédente est invalide: ${retryReason}`);
    }

    return [
        "Génère une seule question de daily quiz adaptatif à partir du contexte ci-dessous.",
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

function validateGeneratedDailyQuestion(args: {
    question: QuizOutput["questions"][number];
    input: GenerateQuizInput;
    target: DailyQuizTargetCompetency;
}) {
    const {question, input, target} = args;
    const competencySlug = question.competencySlug.trim();
    if (competencySlug !== target.competencySlug) {
        throw new DailyQuizGenerationError(
            `La question cible une compétence hors scope: "${competencySlug}".`,
        );
    }

    const normalizedQuestionText = normalizeText(question.text);
    if (!normalizedQuestionText || normalizedQuestionText.length < 12) {
        throw new DailyQuizGenerationError("La question est vide ou trop courte.");
    }

    const allowedQuestionTypes = new Set(input.generationParameters.allowedQuestionTypes);
    const resolvedType = normalizeQuestionType(question.type);
    if (!allowedQuestionTypes.has(resolvedType)) {
        throw new DailyQuizGenerationError(
            `Le type de question "${resolvedType}" n'est pas autorisé.`,
        );
    }

    if (resolvedType === QuizQuestionType.single_choice) {
        validateSingleChoiceQuestion(question, 0);
    }
}

const buildDailyQuizTitle = (context: DailyQuizGenerationContext) =>
    context.languageCode.startsWith("fr")
        ? `Quiz quotidien - ${context.quizInput.job.title}`
        : `Daily quiz - ${context.quizInput.job.title}`;

const buildDailyQuizDescription = (context: DailyQuizGenerationContext) =>
    context.languageCode.startsWith("fr")
        ? `Quiz adaptatif du jour pour ${context.quizInput.job.title}.`
        : `Adaptive daily quiz for ${context.quizInput.job.title}.`;

const buildTemplateQuestionForTarget = (
    context: DailyQuizGenerationContext,
    target: DailyQuizTargetCompetency,
): QuizOutput["questions"][number] => {
    const isFrench = context.languageCode.startsWith("fr");

    return {
        text: isFrench
            ? `Dans le métier ${context.quizInput.job.title}, quelle action illustre le mieux la compétence "${target.competencyName}" ?`
            : `For the ${context.quizInput.job.title} role, which action best demonstrates the "${target.competencyName}" competency?`,
        competencySlug: target.competencySlug,
        type: QuizQuestionType.single_choice,
        difficulty: target.recommendedDifficulty,
        timeLimitInSeconds: 30,
        points: 1,
        responses: isFrench
            ? [
                {
                    text: `Appliquer ${target.competencyName.toLowerCase()} de manière rigoureuse et adaptée au contexte.`,
                    isCorrect: true,
                },
                {
                    text: "Ignorer les contraintes du contexte métier.",
                    isCorrect: false,
                },
                {
                    text: "Choisir une action au hasard sans vérification.",
                    isCorrect: false,
                },
                {
                    text: "Reporter l'analyse sans traiter le besoin.",
                    isCorrect: false,
                },
            ]
            : [
                {
                    text: `Apply ${target.competencyName.toLowerCase()} rigorously and in context.`,
                    isCorrect: true,
                },
                {
                    text: "Ignore the role-specific constraints.",
                    isCorrect: false,
                },
                {
                    text: "Choose an action randomly without checking.",
                    isCorrect: false,
                },
                {
                    text: "Delay the analysis instead of addressing the need.",
                    isCorrect: false,
                },
            ],
    };
};

async function generateQuestionForTarget(args: {
    context: DailyQuizGenerationContext;
    promptPayload: DailyQuizPromptPayload;
    target: DailyQuizTargetCompetency;
}): Promise<QuizOutput["questions"][number]> {
    const {context, promptPayload, target} = args;
    const promptTarget = promptPayload.targets.find((item) => item.competencySlug === target.competencySlug);
    if (!promptTarget) {
        throw new DailyQuizGenerationError(
            `Impossible de résoudre le contexte prompt pour "${target.competencySlug}".`,
        );
    }

    const questionPayload = buildSingleQuestionPromptPayload(promptPayload, promptTarget);
    const systemPrompt = buildSingleQuestionSystemPrompt(context, promptTarget);
    let lastError: unknown;

    for (let attempt = 1; attempt <= MAX_GENERATION_ATTEMPTS; attempt += 1) {
        try {
            const generated = await withQuestionAttemptTimeout(
                litellmClient.chatStructured(
                    [
                        {role: "system", content: systemPrompt},
                        {
                            role: "user",
                            content: buildSingleQuestionUserPrompt(
                                questionPayload,
                                attempt > 1 && lastError instanceof Error
                                    ? lastError.message
                                    : undefined,
                            ),
                        },
                    ],
                    singleDailyQuestionSchema,
                    {
                        model: process.env.LITELLM_CHAT_MODEL ?? process.env.OPENAI_MODEL,
                        temperature: 0.2,
                        maxTokens: 1200,
                    },
                ),
            );

            validateGeneratedDailyQuestion({
                question: generated.question,
                input: context.quizInput,
                target,
            });

            return generated.question;
        } catch (error) {
            if (
                isTemplateFallbackEligible(error)
                || (attempt >= 2 && isStructuredOutputFallbackEligible(error))
            ) {
                const fallbackQuestion = buildTemplateQuestionForTarget(context, target);
                console.warn(
                    `[daily-quiz-agent] using template fallback for "${target.competencySlug}"`,
                    error,
                );
                return fallbackQuestion;
            }

            lastError = error;
            if (attempt >= MAX_GENERATION_ATTEMPTS) {
                throw error;
            }

            console.warn(
                `[daily-quiz-agent] invalid question generation attempt ${attempt}/${MAX_GENERATION_ATTEMPTS} for "${target.competencySlug}"`,
                error,
            );
        }
    }

    throw lastError instanceof Error
        ? lastError
        : new Error(`Daily question generation failed for "${target.competencySlug}".`);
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
    const generatedQuiz: QuizOutput = {
        title: buildDailyQuizTitle(context),
        description: buildDailyQuizDescription(context),
        questions: [],
    };

    for (const target of targets) {
        generatedQuiz.questions.push(await generateQuestionForTarget({
            context,
            promptPayload,
            target,
        }));
    }

    validateGeneratedDailyQuiz({
        generatedQuiz,
        input: context.quizInput,
        targets,
    });

    return normalizeGeneratedQuiz(generatedQuiz, targets, context.quizInput);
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
