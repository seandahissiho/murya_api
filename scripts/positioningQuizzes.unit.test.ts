import assert from "node:assert/strict";
import test from "node:test";
import { QuizType } from "@prisma/client";

process.env.NODE_ENV ??= "test";
process.env.API_BASE_URL ??= "http://unit.test";

const jobsService = require("../src/services/jobs.services") as typeof import("../src/services/jobs.services");
const userJobsService = require("../src/services/user_jobs.services") as typeof import("../src/services/user_jobs.services");
const db = require("../src/config/db") as typeof import("../src/config/db");
const translate = require("../src/i18n/translate") as typeof import("../src/i18n/translate");
const jobRepoModule = require("../src/mci/agents/positioningQuizzesAgent/jobRepo") as typeof import("../src/mci/agents/positioningQuizzesAgent/jobRepo");
const buildAllModule = require("../src/mci/agents/positioningQuizzesAgent/buildAllPositioningQuizzesForJob") as typeof import("../src/mci/agents/positioningQuizzesAgent/buildAllPositioningQuizzesForJob");
const buildQuestionBankModule = require("../src/mci/agents/positioningQuizzesAgent/buildQuestionBank") as typeof import("../src/mci/agents/positioningQuizzesAgent/buildQuestionBank");
const generateQuestionsModule = require("../src/mci/agents/positioningQuizzesAgent/generateQuestionsForSingleCompetency") as typeof import("../src/mci/agents/positioningQuizzesAgent/generateQuestionsForSingleCompetency");
const generateResponsesModule = require("../src/mci/agents/positioningQuizzesAgent/generateResponsesForQuestion") as typeof import("../src/mci/agents/positioningQuizzesAgent/generateResponsesForQuestion");
const knowledgeBaseContextModule = require("../src/mci/agents/positioningQuizzesAgent/knowledgeBaseContext") as typeof import("../src/mci/agents/positioningQuizzesAgent/knowledgeBaseContext");
const persistAgentModule = require("../src/mci/agents/positioningQuizzesAgent/persistPositioningQuizzesForJob") as typeof import("../src/mci/agents/positioningQuizzesAgent/persistPositioningQuizzesForJob");

type RestoreFn = () => void;

const DIFFICULTIES = ["EASY", "MEDIUM", "DIFFICULT", "EXPERT"] as const;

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

const silenceConsole = (): RestoreFn[] => ([
    patch(console, "log", () => undefined),
    patch(console, "warn", () => undefined),
    patch(console, "error", () => undefined),
]);

const createResponses = (prefix: string) => ([
    { text: `${prefix} bonne réponse`, isCorrect: true, metadata: null },
    { text: `${prefix} distracteur 1`, isCorrect: false, metadata: null },
    { text: `${prefix} distracteur 2`, isCorrect: false, metadata: null },
    { text: `${prefix} distracteur 3`, isCorrect: false, metadata: null },
]);

const createJobScope = () => {
    const levels = ["EASY", "MEDIUM", "DIFFICULT", "EXPERT", "MEDIUM"] as const;
    const families = Array.from({ length: 5 }, (_, familyIndex) => ({
        id: `family-${familyIndex + 1}`,
        slug: `family_${familyIndex + 1}`,
        name: `Family ${familyIndex + 1}`,
        competencies: Array.from({ length: 10 }, (_, competencyIndex) => ({
            slug: `family_${familyIndex + 1}_competency_${String(competencyIndex + 1).padStart(2, "0")}`,
            name: `Competency ${familyIndex + 1}-${competencyIndex + 1}`,
            description: `Description ${familyIndex + 1}-${competencyIndex + 1}`,
            acquisitionLevel: levels[competencyIndex % levels.length],
            sourceJobSlugs: ["analyste_data"],
            sourceFamilySlugs: [`family_${familyIndex + 1}`],
            importanceScore: {
                jobCount: 1,
                familyCount: 1,
                acquisitionWeight: 1,
            },
        })),
    }));

    return {
        kind: "JOB" as const,
        slug: "analyste_data",
        title: "Analyste data",
        description: "Description métier",
        jobId: "job-1",
        families,
        competencies: families.flatMap((family) => family.competencies),
    };
};

const createJobFamilyScope = () => {
    const competencies = Array.from({ length: 50 }, (_, index) => ({
        slug: `global_competency_${String(index + 1).padStart(2, "0")}`,
        name: `Global competency ${index + 1}`,
        description: `Global description ${index + 1}`,
        acquisitionLevel: DIFFICULTIES[index % DIFFICULTIES.length],
        sourceJobSlugs: ["job_alpha", "job_beta"],
        sourceFamilySlugs: [`family_${(index % 5) + 1}`],
        importanceScore: {
            jobCount: 3 - (index % 2),
            familyCount: 2 - (index % 2),
            acquisitionWeight: 4 - (index % 4),
        },
    }));

    return {
        kind: "JOB_FAMILY" as const,
        slug: "data_family",
        title: "Data family",
        description: "Description famille",
        jobFamilyId: "job-family-1",
        jobs: [
            { id: "job-a", slug: "job_alpha", title: "Job Alpha", description: "Alpha" },
            { id: "job-b", slug: "job_beta", title: "Job Beta", description: "Beta" },
            { id: "job-c", slug: "job_gamma", title: "Job Gamma", description: "Gamma" },
        ],
        competencies,
    };
};

const createBankForScope = (scope: any) => {
    const orderedCompetencies =
        scope.kind === "JOB"
            ? scope.families.flatMap((family: any) => family.competencies)
            : scope.competencies;

    return {
        scope: { kind: scope.kind, slug: scope.slug },
        title: scope.title,
        slug: scope.slug,
        competencies: orderedCompetencies.map((competency: any, competencyIndex: number) => ({
            competency,
            questions: DIFFICULTIES.map((difficulty, difficultyIndex) => ({
                id: `q_${String(competencyIndex * 4 + difficultyIndex + 1).padStart(4, "0")}`,
                text: `${competency.slug} ${difficulty}`,
                competencySlug: competency.slug,
                difficulty,
                timeLimitInSeconds: 20 + difficultyIndex * 10,
                points: 100 + difficultyIndex * 10,
                mediaUrl: null,
                metadata: null,
                responses: createResponses(`${competency.slug}-${difficulty}`),
            })),
        })),
    };
};

const createJobFamilyLoaderRecord = () => {
    const familyA = { id: "family-a", slug: "family_a", name: "Family A" };
    const familyB = { id: "family-b", slug: "family_b", name: "Family B" };

    const createOccurrence = (slug: string, level: string, family: typeof familyA) => ({
        competency: {
            slug,
            name: slug,
            description: `Description ${slug}`,
            level,
        },
        subFamily: {
            id: `${family.id}-sub`,
            slug: `${family.slug}_sub`,
            name: `${family.name} sub`,
            family,
        },
    });

    const fillerSlugs = Array.from({ length: 49 }, (_, index) =>
        `comp_${String(index + 1).padStart(2, "0")}`,
    );

    const jobAlphaOccurrences = [
        createOccurrence("comp_top_a", "EXPERT", familyA),
        createOccurrence("comp_top_b", "EXPERT", familyA),
        createOccurrence("comp_top_c", "MEDIUM", familyA),
        ...fillerSlugs.slice(0, 17).map((slug) => createOccurrence(slug, "MEDIUM", familyA)),
        createOccurrence("zz_tail_1", "EASY", familyA),
    ];

    const jobBetaOccurrences = [
        createOccurrence("comp_top_a", "EXPERT", familyB),
        createOccurrence("comp_top_b", "EXPERT", familyA),
        createOccurrence("comp_top_c", "EXPERT", familyB),
        ...fillerSlugs.slice(17, 33).map((slug) => createOccurrence(slug, "MEDIUM", familyB)),
        createOccurrence("zz_tail_2", "EASY", familyB),
    ];

    const jobGammaOccurrences = [
        createOccurrence("comp_top_a", "EXPERT", familyA),
        createOccurrence("comp_top_b", "EXPERT", familyA),
        ...fillerSlugs.slice(33).map((slug) => createOccurrence(slug, "MEDIUM", familyA)),
    ];

    return {
        id: "job-family-1",
        slug: "data_family",
        name: "Data family",
        description: "Description famille",
        jobs: [
            {
                id: "job-a",
                slug: "job_alpha",
                title: "Job Alpha",
                description: "Alpha",
                jobSubfamilyCompetencies: jobAlphaOccurrences,
                competencies: [],
            },
            {
                id: "job-b",
                slug: "job_beta",
                title: "Job Beta",
                description: "Beta",
                jobSubfamilyCompetencies: jobBetaOccurrences,
                competencies: [],
            },
            {
                id: "job-c",
                slug: "job_gamma",
                title: "Job Gamma",
                description: "Gamma",
                jobSubfamilyCompetencies: jobGammaOccurrences,
                competencies: [],
            },
        ],
    };
};

test("JOB scope builds 5 deterministic quizzes with 2 competencies from each family per quiz", async () => {
    const jobScope = createJobScope();
    const restores = [
        ...silenceConsole(),
        patch(buildQuestionBankModule, "buildQuestionBank", async () => createBankForScope(jobScope)),
    ];

    try {
        const first = await buildAllModule.buildAllPositioningQuizzes(
            { kind: "JOB", slug: jobScope.slug },
            jobScope as any,
        );
        const second = await buildAllModule.buildAllPositioningQuizzes(
            { kind: "JOB", slug: jobScope.slug },
            jobScope as any,
        );

        assert.equal(first.quizzes.length, 5);
        first.quizzes.forEach((quiz) => {
            assert.equal(quiz.questions.length, 10);

            jobScope.families.forEach((family) => {
                const count = quiz.questions.filter((question) =>
                    family.competencies.some((competency: any) => competency.slug === question.competencySlug),
                ).length;
                assert.equal(count, 2);
            });
        });

        const globalCompetencySlugs = first.quizzes.flatMap((quiz) =>
            quiz.questions.map((question) => question.competencySlug),
        );
        assert.equal(globalCompetencySlugs.length, 50);
        assert.equal(new Set(globalCompetencySlugs).size, 50);
        assert.deepEqual(first, second);
    } finally {
        restoreAll(restores);
    }
});

test("JOB scope fails hard when invariants 5/10/50 are not respected", async () => {
    const invalidScope = createJobScope();
    invalidScope.families.pop();

    await assert.rejects(
        buildAllModule.buildAllPositioningQuizzes(
            { kind: "JOB", slug: invalidScope.slug },
            invalidScope as any,
        ),
        /exactly 5 families/,
    );
});

test("JOB_FAMILY loader ranks competencies globally and retains exactly 50 unique slugs", async () => {
    const restores = [
        patch(db.prisma.jobFamily, "findUnique", async () => createJobFamilyLoaderRecord()),
    ];

    try {
        const scope = await jobRepoModule.loadPositioningScopeForJobFamily("data_family");

        assert.equal(scope.competencies.length, 50);
        assert.equal(new Set(scope.competencies.map((competency) => competency.slug)).size, 50);
        assert.equal(scope.competencies[0].slug, "comp_top_a");
        assert.equal(scope.competencies[1].slug, "comp_top_b");
        assert.equal(scope.competencies.some((competency) => competency.slug === "zz_tail_1"), false);
        assert.equal(scope.competencies.some((competency) => competency.slug === "zz_tail_2"), false);
    } finally {
        restoreAll(restores);
    }
});

test("JOB_FAMILY scope builds 5 quizzes of 10 questions covering the selected top 50", async () => {
    const jobFamilyScope = createJobFamilyScope();
    const restores = [
        ...silenceConsole(),
        patch(buildQuestionBankModule, "buildQuestionBank", async () => createBankForScope(jobFamilyScope)),
    ];

    try {
        const result = await buildAllModule.buildAllPositioningQuizzes(
            { kind: "JOB_FAMILY", slug: jobFamilyScope.slug },
            jobFamilyScope as any,
        );

        assert.equal(result.quizzes.length, 5);
        result.quizzes.forEach((quiz) => assert.equal(quiz.questions.length, 10));

        const competencySlugs = result.quizzes.flatMap((quiz) =>
            quiz.questions.map((question) => question.competencySlug),
        );
        assert.equal(new Set(competencySlugs).size, 50);
        assert.deepEqual(
            Array.from(new Set(competencySlugs)).sort(),
            jobFamilyScope.competencies.map((competency) => competency.slug).sort(),
        );
    } finally {
        restoreAll(restores);
    }
});

test("buildQuestionBank fails when one competency does not produce a valid response batch", async () => {
    const jobFamilyScope = createJobFamilyScope();

    const restores = [
        ...silenceConsole(),
        patch(knowledgeBaseContextModule, "createKnowledgeBaseContextCache", () => ({
            get: async (_scope: any, competency: any) => `KB ${competency.slug}`,
        })),
        patch(generateQuestionsModule, "generateQuestionsForSingleCompetency", async ({ competency }: any) =>
            DIFFICULTIES.map((difficulty, difficultyIndex) => ({
                text: `${competency.slug} ${difficulty}`,
                competencySlug: competency.slug,
                difficulty,
                timeLimitInSeconds: 20 + difficultyIndex,
            })),
        ),
        patch(generateResponsesModule, "generateResponsesForCompetency", async ({ competency, questions }: any) => {
            const responsesByQuestionId = new Map<string, any[]>();
            questions.forEach((question: any) => {
                responsesByQuestionId.set(
                    question.id,
                    competency.slug === "global_competency_01" && question.difficulty === "EASY"
                        ? createResponses(question.id).slice(0, 3)
                        : createResponses(question.id),
                );
            });
            return responsesByQuestionId;
        }),
    ];

    try {
        await assert.rejects(
            buildQuestionBankModule.buildQuestionBank(
                { kind: "JOB_FAMILY", slug: jobFamilyScope.slug },
                jobFamilyScope as any,
            ),
            /exactly 4 responses/,
        );
    } finally {
        restoreAll(restores);
    }
});

test("buildQuestionBank keeps the cost model at 50 question calls, 50 response calls and 50 KB reads", async () => {
    const jobFamilyScope = createJobFamilyScope();
    let kbReadCount = 0;
    let questionCallCount = 0;
    let responseCallCount = 0;

    const restores = [
        ...silenceConsole(),
        patch(knowledgeBaseContextModule, "createKnowledgeBaseContextCache", () => ({
            get: async (_scope: any, competency: any) => {
                kbReadCount += 1;
                return `KB ${competency.slug}`;
            },
        })),
        patch(generateQuestionsModule, "generateQuestionsForSingleCompetency", async ({ competency }: any) => {
            questionCallCount += 1;
            return DIFFICULTIES.map((difficulty, difficultyIndex) => ({
                text: `${competency.slug} ${difficulty}`,
                competencySlug: competency.slug,
                difficulty,
                timeLimitInSeconds: 20 + difficultyIndex,
            }));
        }),
        patch(generateResponsesModule, "generateResponsesForCompetency", async ({ questions }: any) => {
            responseCallCount += 1;
            return new Map(
                questions.map((question: any) => [question.id, createResponses(question.id)]),
            );
        }),
    ];

    try {
        const bank = await buildQuestionBankModule.buildQuestionBank(
            { kind: "JOB_FAMILY", slug: jobFamilyScope.slug },
            jobFamilyScope as any,
        );

        assert.equal(bank.competencies.length, 50);
        assert.equal(kbReadCount, 50);
        assert.equal(questionCallCount, 50);
        assert.equal(responseCallCount, 50);
    } finally {
        restoreAll(restores);
    }
});

test("persistPositioningQuizzesForJobFamily sends deterministic indexes to the dedicated jobFamilies endpoint", async () => {
    let capturedUrl = "";
    let capturedPayload: any = null;

    const restores = [
        ...silenceConsole(),
        patch(buildAllModule, "buildAllPositioningQuizzes", async () => ({
            scope: { kind: "JOB_FAMILY", slug: "data_family" },
            title: "Data family",
            slug: "data_family",
            quizzes: [
                {
                    index: 1,
                    title: "Quiz 1",
                    description: "Description",
                    questions: [
                        {
                            id: "q-1",
                            text: "Question 1",
                            competencySlug: "global_competency_01",
                            difficulty: "MEDIUM",
                            timeLimitInSeconds: 30,
                            points: 110,
                            mediaUrl: null,
                            metadata: null,
                            responses: createResponses("q-1"),
                        },
                    ],
                },
            ],
        })),
        patch(globalThis, "fetch", async (url: string, init?: any) => {
            capturedUrl = url;
            capturedPayload = JSON.parse(init?.body ?? "{}");
            return {
                ok: true,
                status: 201,
                text: async () => "",
            };
        }),
    ];

    try {
        await persistAgentModule.persistPositioningQuizzesForJobFamily("data_family");

        assert.equal(capturedUrl, "http://unit.test/jobFamilies/data_family/positioning-quizzes");
        assert.equal(capturedPayload.title, "Data family");
        assert.equal(capturedPayload.quizzes[0].questions[0].index, 0);
        assert.deepEqual(
            capturedPayload.quizzes[0].questions[0].responses.map((response: any) => response.index),
            [0, 1, 2, 3],
        );
        assert.equal("id" in capturedPayload.quizzes[0].questions[0], false);
    } finally {
        restoreAll(restores);
    }
});

test("savePositioningQuizzesForJob sorts imported questions and responses by index", async () => {
    const createdQuizPayloads: any[] = [];
    const tx = {
        job: {
            findUnique: async () => ({ id: "job-1", slug: "analyste_data", title: "Analyste data" }),
        },
        jobFamily: {
            findUnique: async () => null,
        },
        quiz: {
            updateMany: async () => ({ count: 0 }),
            create: async (args: any) => {
                createdQuizPayloads.push(args);
                return { id: `quiz-${createdQuizPayloads.length}` };
            },
        },
        competency: {
            findMany: async () => [
                { id: "comp-1", slug: "competency_a" },
                { id: "comp-2", slug: "competency_b" },
            ],
        },
    };

    const payload = {
        title: "Analyste data",
        slug: "analyste_data",
        quizzes: [
            {
                index: 1,
                title: "Quiz 1",
                description: "Desc",
                questions: [
                    {
                        index: 1,
                        text: "Question 2",
                        competencySlug: "competency_b",
                        difficulty: "MEDIUM",
                        timeLimitInSeconds: 30,
                        points: 110,
                        responses: [
                            { index: 1, text: "B", isCorrect: false, metadata: null },
                            { index: 0, text: "A", isCorrect: true, metadata: null },
                            { index: 3, text: "D", isCorrect: false, metadata: null },
                            { index: 2, text: "C", isCorrect: false, metadata: null },
                        ],
                    },
                    {
                        index: 0,
                        text: "Question 1",
                        competencySlug: "competency_a",
                        difficulty: "EASY",
                        timeLimitInSeconds: 30,
                        points: 100,
                        responses: [
                            { index: 2, text: "C", isCorrect: false, metadata: null },
                            { index: 0, text: "A", isCorrect: true, metadata: null },
                            { index: 3, text: "D", isCorrect: false, metadata: null },
                            { index: 1, text: "B", isCorrect: false, metadata: null },
                        ],
                    },
                ],
            },
        ],
    };

    const restores = [
        patch(db.prisma, "$transaction", async (callback: (client: unknown) => Promise<unknown>) => callback(tx)),
    ];

    try {
        await jobsService.savePositioningQuizzesForJob(payload);

        assert.equal(createdQuizPayloads.length, 1);
        assert.equal(createdQuizPayloads[0].data.positioningIndex, 1);
        const createdItems = createdQuizPayloads[0].data.items.create;

        assert.deepEqual(createdItems.map((item: any) => item.index), [0, 1]);
        assert.equal(createdItems[0].question.create.text, "Question 1");
        assert.deepEqual(
            createdItems[0].question.create.responses.create.map((response: any) => response.index),
            [0, 1, 2, 3],
        );
        assert.deepEqual(
            createdItems[1].question.create.responses.create.map((response: any) => response.index),
            [0, 1, 2, 3],
        );
    } finally {
        restoreAll(restores);
    }
});

test("savePositioningQuizzesForJobFamily persists POSITIONING quizzes on jobFamilyId", async () => {
    const createdQuizPayloads: any[] = [];
    const tx = {
        job: {
            findUnique: async () => null,
        },
        jobFamily: {
            findUnique: async () => ({ id: "jf-1", slug: "data_family", name: "Data family" }),
        },
        quiz: {
            updateMany: async (args: any) => args,
            create: async (args: any) => {
                createdQuizPayloads.push(args);
                return { id: `quiz-${createdQuizPayloads.length}` };
            },
        },
        competency: {
            findMany: async () => [
                { id: "comp-1", slug: "global_competency_01" },
            ],
        },
    };

    const restores = [
        patch(db.prisma, "$transaction", async (callback: (client: unknown) => Promise<unknown>) => callback(tx)),
    ];

    try {
        await jobsService.savePositioningQuizzesForJobFamily({
            title: "Data family",
            slug: "data_family",
            quizzes: [
                {
                    index: 1,
                    title: "Quiz 1",
                    description: "Desc",
                    questions: [
                        {
                            index: 0,
                            text: "Question 1",
                            competencySlug: "global_competency_01",
                            difficulty: "EASY",
                            timeLimitInSeconds: 30,
                            points: 100,
                            responses: createResponses("q1").map((response, index) => ({
                                ...response,
                                index,
                            })),
                        },
                    ],
                },
            ],
        });

        assert.equal(createdQuizPayloads.length, 1);
        assert.equal(createdQuizPayloads[0].data.jobFamilyId, "jf-1");
        assert.equal(createdQuizPayloads[0].data.positioningIndex, 1);
        assert.equal(createdQuizPayloads[0].data.type, QuizType.POSITIONING);
    } finally {
        restoreAll(restores);
    }
});

test("retrievePositioningQuizForJob deactivates stale user quizzes linked to inactive quizzes before reassigning active ones", async () => {
    const userJobFindArgs: any[] = [];
    const jobFindArgs: any[] = [];
    const userQuizFindManyArgs: any[] = [];
    const createdUserQuizzes: any[] = [];
    const userQuizUpdateManyArgs: any[] = [];
    let userQuizFindManyCallCount = 0;

    const restores = [
        ...silenceConsole(),
        patch(translate, "resolveFields", async ({ base }: any) => base),
        patch(db.prisma.userJob, "findUnique", async (args: any) => {
            userJobFindArgs.push(args);
            return {
                id: "user-job-1",
                quizzes: [],
            };
        }),
        patch(db.prisma.job, "findUnique", async (args: any) => {
            jobFindArgs.push(args);
            return {
                quizzes: [
                    {
                        id: "quiz-active",
                        positioningIndex: 1,
                        items: [
                            {
                                pointsOverride: null,
                                question: {
                                    defaultPoints: 10,
                                },
                            },
                        ],
                    },
                ],
            };
        }),
        patch(db.prisma.userQuiz, "findMany", async (args: any) => {
            userQuizFindManyArgs.push(args);
            userQuizFindManyCallCount += 1;

            if (userQuizFindManyCallCount === 1) {
                return [{ id: "user-quiz-stale" }];
            }
            if (userQuizFindManyCallCount === 2) {
                return [];
            }
            return [{ quizId: "quiz-active", index: 0 }];
        }),
        patch(db.prisma.userQuiz, "updateMany", async (args: any) => {
            userQuizUpdateManyArgs.push(args);
            return { count: 1 };
        }),
        patch(db.prisma.userQuiz, "create", async (args: any) => {
            createdUserQuizzes.push(args);
            return { id: "user-quiz-1", ...args.data };
        }),
        patch(db.prisma.userQuiz, "count", async () => 0),
        patch(db.prisma.userJob, "update", async () => ({ id: "user-job-1" })),
        patch(db.prisma.quiz, "findUnique", async () => ({
            id: "quiz-active",
            title: "Quiz actif",
            description: "Description",
            items: [
                {
                    index: 0,
                    quizId: "quiz-active",
                    questionId: "question-1",
                    pointsOverride: null,
                    timeLimitOverrideS: null,
                    question: {
                        id: "question-1",
                        text: "Question active",
                        defaultPoints: 10,
                        defaultTimeLimitS: 30,
                        responses: [
                            {
                                id: "response-1",
                                index: 0,
                                text: "Réponse",
                                answerOptions: [],
                            },
                        ],
                        competency: {
                            id: "comp-1",
                            name: "Compétence",
                            description: "Description",
                        },
                    },
                },
            ],
        })),
    ];

    try {
        const quiz = await userJobsService.retrievePositioningQuizForJob(
            {
                id: "user-job-1",
                jobId: "job-1",
                userId: "user-1",
                completedQuizzes: 0,
            } as any,
            "fr",
        );

        assert.equal(quiz.id, "quiz-active");
        assert.equal(createdUserQuizzes.length, 1);
        assert.equal(createdUserQuizzes[0].data.quizId, "quiz-active");
        assert.equal(createdUserQuizzes[0].data.index, 0);
        assert.equal(userQuizUpdateManyArgs.length, 1);
        assert.deepEqual(userQuizUpdateManyArgs[0].data, { isActive: false });
        assert.deepEqual(
            jobFindArgs[0].select.quizzes.orderBy,
            [
                { positioningIndex: 'asc' },
                { createdAt: 'asc' },
            ],
        );
        assert.deepEqual(
            userJobFindArgs[0].select.quizzes.where,
            {
                type: QuizType.POSITIONING,
                isActive: true,
                quiz: {
                    is: {
                        isActive: true,
                    },
                },
            },
        );
        assert.deepEqual(
            userQuizFindManyArgs[0].where.quiz,
            { is: { isActive: false } },
        );
    } finally {
        restoreAll(restores);
    }
});
