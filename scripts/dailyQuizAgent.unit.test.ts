import assert from "node:assert/strict";
import test from "node:test";
import {JobProgressionLevel, QuizQuestionType} from "@prisma/client";

process.env.NODE_ENV ??= "test";

const dailyQuizAgentModule = require("../src/mci/agents/dailyQuizAgent") as typeof import("../src/mci/agents/dailyQuizAgent");
const dailyQuizKnowledgeBaseModule = require("../src/mci/agents/dailyQuizAgent/knowledgeBaseContext") as typeof import("../src/mci/agents/dailyQuizAgent/knowledgeBaseContext");
const litellmModule = require("../src/mci/llm/litellm-adapter") as typeof import("../src/mci/llm/litellm-adapter");

type RestoreFn = () => void;

const patch = (target: object, key: PropertyKey, value: unknown): RestoreFn => {
    const store = target as Record<PropertyKey, unknown>;
    const original = store[key];
    store[key] = value;
    return () => {
        store[key] = original;
    };
};

const restoreAll = (restores: RestoreFn[]) => {
    for (const restore of restores.reverse()) {
        restore();
    }
};

const extractDailyPromptPayload = (messages: Array<{role: string; content: string}>) => {
    const userMessage = messages.find((message) => message.role === "user")?.content ?? "";
    const match = userMessage.match(/PROMPT_CONTEXT_JSON_START\n([\s\S]*?)\nPROMPT_CONTEXT_JSON_END/);
    if (!match) {
        throw new Error("Daily quiz prompt payload not found");
    }

    return JSON.parse(match[1]) as {
        quizScope: {title: string};
        languageCode: string;
        targets: Array<{
            competencySlug: string;
            competencyName: string;
            recommendedDifficulty?: string;
        }>;
    };
};

const buildDailyQuizFromPrompt = (messages: Array<{role: string; content: string}>) => {
    const payload = extractDailyPromptPayload(messages);

    return {
        title: `${payload.quizScope.title} Daily quiz`,
        description: `${payload.languageCode} adaptive daily quiz`,
        level: "MEDIUM",
        questions: payload.targets.map((target, index) => ({
            text: `${target.competencyName} question ${index + 1}`,
            competencySlug: target.competencySlug,
            type: "single_choice",
            difficulty: target.recommendedDifficulty ?? "MEDIUM",
            timeLimitInSeconds: 30,
            points: 1,
            responses: [
                {
                    text: `${target.competencyName} correct ${index + 1}`,
                    isCorrect: true,
                },
                {
                    text: `${target.competencyName} wrong A ${index + 1}`,
                    isCorrect: false,
                },
                {
                    text: `${target.competencyName} wrong B ${index + 1}`,
                    isCorrect: false,
                },
                {
                    text: `${target.competencyName} wrong C ${index + 1}`,
                    isCorrect: false,
                },
            ],
        })),
    };
};

const createGenerationContext = () => {
    const competencies = Array.from({length: 12}, (_, index) => {
        const familySlug = index < 6 ? "family_a" : "family_b";
        const familyName = index < 6 ? "Family A" : "Family B";
        return {
            id: `competency-${index + 1}`,
            slug: `competency_${String(index + 1).padStart(2, "0")}`,
            name: `Competency ${index + 1}`,
            type: "HARD_SKILL" as const,
            level: index % 4 === 0 ? "EASY" : index % 4 === 1 ? "MEDIUM" : index % 4 === 2 ? "HARD" : "EXPERT",
            familySlug,
            subFamilySlug: null,
        };
    });

    const competencySummaries = competencies.map((competency, index) => ({
        competencyId: competency.id,
        competencySlug: competency.slug,
        competencyName: competency.name,
        type: competency.type,
        familyId: competency.familySlug,
        familySlug: competency.familySlug,
        familyName: competency.familySlug === "family_a" ? "Family A" : "Family B",
        subFamilyId: null,
        subFamilySlug: null,
        attemptsLast5Quizzes: 2,
        correctCount: index < 4 ? 0 : index < 8 ? 1 : 2,
        wrongCount: index < 4 ? 2 : index < 8 ? 1 : 0,
        successRate: index < 4 ? 0.1 : index < 8 ? 0.55 : 0.95,
        avgTimeToAnswer: 12 + index,
        lastSeenAt: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
        difficultyHistogram: {
            EASY: 1,
            MEDIUM: 1,
            HARD: 0,
            EXPERT: 0,
        },
        globalStats: {
            percentage: index < 4 ? 15 : index < 8 ? 55 : 90,
            attemptsCount: 5,
            bestScore: index < 4 ? 20 : index < 8 ? 60 : 95,
            level: competency.level,
        },
    }));

    return {
        userId: "user-1",
        userJobId: "user-job-1",
        userJob: {
            id: "user-job-1",
            scope: "JOB",
            job: {
                id: "job-1",
                slug: "analyste_data",
                title: "Analyste data",
            },
        },
        activeJobIds: ["job-1"],
        activeJobSlugs: ["analyste_data"],
        languageCode: "fr",
        generationParameters: {
            numberOfQuestions: 10,
            allowedQuestionTypes: [QuizQuestionType.single_choice],
            focusWeakCompetenciesRatio: 0.6,
            includeStrongForReviewRatio: 0.2,
            avoidQuestionIds: [],
            targetJobProgressionLevel: JobProgressionLevel.JUNIOR,
        },
        quizJobId: "job-1",
        quizJobFamilyId: null,
        quizInput: {
            user: {
                id: "user-1",
                leagueTier: "SILVER",
                leaguePoints: 1200,
                winningStreak: 3,
            },
            job: {
                id: "job-1",
                slug: "analyste_data",
                title: "Analyste data",
                description: "Travaille sur la donnée.",
                families: [
                    {id: "family-a", slug: "family_a", name: "Family A"},
                    {id: "family-b", slug: "family_b", name: "Family B"},
                ],
                competencies,
            },
            last5Quizzes: [
                {
                    userQuizId: "user-quiz-1",
                    quizId: "quiz-1",
                    type: "DAILY",
                    assignedAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
                    startedAt: new Date(Date.UTC(2026, 0, 1, 10)).toISOString(),
                    completedAt: new Date(Date.UTC(2026, 0, 1, 10, 5)).toISOString(),
                    totalScore: 8,
                    maxScore: 10,
                    percentage: 80,
                    quizLevel: "MEDIUM",
                    quizTitle: "Quiz 1",
                    quizDescription: "Description",
                    questions: competencies.slice(0, 4).map((competency, index) => ({
                        id: `question-${index + 1}`,
                        text: `Question historique ${index + 1}`,
                        competencyId: competency.id,
                        competencySlug: competency.slug,
                        competencyName: competency.name,
                        familySlug: competency.familySlug,
                        subFamilySlug: null,
                        level: "MEDIUM",
                        type: "single_choice",
                        timeLimitInSeconds: 30,
                        index,
                        responses: [
                            {id: `response-${index + 1}-1`, text: "A", isCorrect: true, index: 0},
                            {id: `response-${index + 1}-2`, text: "B", isCorrect: false, index: 1},
                        ],
                        userAnswer: {
                            isCorrect: index >= 2,
                            timeToAnswer: 8,
                            chosenResponseIds: [`response-${index + 1}-1`],
                            freeTextAnswer: null,
                            score: index >= 2 ? 1 : 0,
                        },
                    })),
                },
            ],
            competencySummaries,
            familySummaries: [
                {
                    familyId: "family-a",
                    familySlug: "family_a",
                    familyName: "Family A",
                    userKiviatValue: 2,
                    targetKiviatValue: 4,
                    questionsCountLast5Quizzes: 10,
                    successRateLast5Quizzes: 0.35,
                    avgQuestionLevel: "MEDIUM",
                },
                {
                    familyId: "family-b",
                    familySlug: "family_b",
                    familyName: "Family B",
                    userKiviatValue: 3,
                    targetKiviatValue: 4,
                    questionsCountLast5Quizzes: 10,
                    successRateLast5Quizzes: 0.65,
                    avgQuestionLevel: "HARD",
                },
            ],
            generationParameters: {
                numberOfQuestions: 10,
                allowedQuestionTypes: [QuizQuestionType.single_choice],
                focusWeakCompetenciesRatio: 0.6,
                includeStrongForReviewRatio: 0.2,
                avoidQuestionIds: [],
                targetJobProgressionLevel: JobProgressionLevel.JUNIOR,
            },
        },
    };
};

test("dailyQuizAgent generates a valid QuizOutput", async () => {
    const restores = [
        patch(dailyQuizKnowledgeBaseModule, "createDailyQuizKnowledgeBaseContextCache", () => ({
            get: async (_scope: unknown, target: {competencySlug: string}) => `KB ${target.competencySlug}`,
        })),
        patch(litellmModule.litellmClient, "chatStructured", async (messages: Array<{role: string; content: string}>) =>
            buildDailyQuizFromPrompt(messages),
        ),
    ];

    try {
        const result = await dailyQuizAgentModule.generateDailyQuizFromContext(createGenerationContext() as any);

        assert.equal(result.questions.length, 10);
        assert.equal(new Set(result.questions.map((question) => question.competencySlug)).size, 10);
        assert.equal(result.questions.every((question) => question.type === "single_choice"), true);
        assert.equal(result.questions.every((question) => question.responses.length === 4), true);
        assert.deepEqual(
            result.questions.map((question) => question.index),
            [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
        );
    } finally {
        restoreAll(restores);
    }
});

test("dailyQuizAgent retries after an invalid LLM response and then succeeds", async () => {
    let callCount = 0;
    const restores = [
        patch(dailyQuizKnowledgeBaseModule, "createDailyQuizKnowledgeBaseContextCache", () => ({
            get: async () => "KB",
        })),
        patch(litellmModule.litellmClient, "chatStructured", async (messages: Array<{role: string; content: string}>) => {
            callCount += 1;
            if (callCount === 1) {
                throw new Error("LLM returned invalid JSON");
            }

            return buildDailyQuizFromPrompt(messages);
        }),
    ];

    try {
        const result = await dailyQuizAgentModule.generateDailyQuizFromContext(createGenerationContext() as any);

        assert.equal(callCount, 2);
        assert.equal(result.questions.length, 10);
    } finally {
        restoreAll(restores);
    }
});

test("dailyQuizAgent fails cleanly when competency slugs are out of scope or answers are incoherent", async () => {
    const restores = [
        patch(dailyQuizKnowledgeBaseModule, "createDailyQuizKnowledgeBaseContextCache", () => ({
            get: async () => "KB",
        })),
        patch(litellmModule.litellmClient, "chatStructured", async (messages: Array<{role: string; content: string}>) => {
            const valid = buildDailyQuizFromPrompt(messages);
            return {
                ...valid,
                questions: valid.questions.map((question: any, index: number) => (
                    index === 0
                        ? {
                            ...question,
                            competencySlug: "out_of_scope_slug",
                            responses: [
                                {text: "Bad correct 1", isCorrect: true},
                                {text: "Bad correct 2", isCorrect: true},
                                {text: "Bad wrong 1", isCorrect: false},
                                {text: "Bad wrong 2", isCorrect: false},
                            ],
                        }
                        : question
                )),
            };
        }),
    ];

    try {
        await assert.rejects(
            dailyQuizAgentModule.generateDailyQuizFromContext(createGenerationContext() as any),
            /hors scope|1 bonne réponse/,
        );
    } finally {
        restoreAll(restores);
    }
});
