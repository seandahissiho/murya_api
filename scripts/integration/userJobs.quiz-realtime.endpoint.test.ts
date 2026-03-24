import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {after, before, test} from "node:test";
import {MURYA_ERROR} from "../../src/constants/errorCodes";
import {clearMciGenerationQueue, initRedis, shutdownRedis} from "../../src/config/redis";
import {litellmClient} from "../../src/mci/llm/litellm-adapter";
import {quizOutputSchema} from "../../src/mci/schemas/quiz.schema";
import {processNextMciJob} from "../../src/mci/workers/mci.worker";
import {realtimeBus} from "../../src/realtime/realtimeBus";
import {
    buildQuizAnswers,
    createRealIntegrationContext,
    jsonHeaders,
    openRealtimeStream,
    registerAndSignin,
    type AuthSession,
    type RealIntegrationContext,
    waitForSseEvent,
} from "../test_helpers/realIntegrationContext";
import {ScenarioTimingTracker} from "../test_helpers/scenarioTimings";

process.env.NODE_ENV ??= "test";
process.env.RUN_HTTP = "false";
process.env.RUN_WORKERS = "false";

type RestoreFn = () => void;

const SUITE = "userJobs.quiz-realtime.endpoint";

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

const extractSingleDailyPromptPayload = (messages: Array<{role: string; content: string}>) => {
    const userMessage = messages.find((message) => message.role === "user")?.content ?? "";
    const match = userMessage.match(/PROMPT_CONTEXT_JSON_START\n([\s\S]*?)\nPROMPT_CONTEXT_JSON_END/);
    if (!match) {
        throw new Error("Single daily question prompt payload not found");
    }

    return JSON.parse(match[1]) as {
        target: {
            competencySlug: string;
            competencyName: string;
            recommendedDifficulty?: string;
        };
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

const buildSingleDailyQuestionFromPrompt = (messages: Array<{role: string; content: string}>) => {
    const payload = extractSingleDailyPromptPayload(messages);
    const target = payload.target;

    return {
        question: {
            text: `${target.competencyName} question`,
            competencySlug: target.competencySlug,
            type: "single_choice",
            difficulty: target.recommendedDifficulty ?? "MEDIUM",
            timeLimitInSeconds: 30,
            points: 1,
            responses: [
                {
                    text: `${target.competencyName} correct`,
                    isCorrect: true,
                },
                {
                    text: `${target.competencyName} wrong A`,
                    isCorrect: false,
                },
                {
                    text: `${target.competencyName} wrong B`,
                    isCorrect: false,
                },
                {
                    text: `${target.competencyName} wrong C`,
                    isCorrect: false,
                },
            ],
        },
    };
};

const processJobsUntil = async (
    predicate: () => Promise<boolean>,
    maxJobs = 8,
) => {
    for (let index = 0; index < maxJobs; index += 1) {
        if (await predicate()) {
            return true;
        }

        await processNextMciJob(1);
    }

    return predicate();
};

let context: RealIntegrationContext;
let tracker: ScenarioTimingTracker;
let session: AuthSession;
let restores: RestoreFn[] = [];

before(async () => {
    context = await createRealIntegrationContext({
        createCatalog: true,
        createPositioningQuests: true,
    });
    tracker = new ScenarioTimingTracker("userJobs.quiz-realtime.endpoint.timings.json");

    restores = [
        patch(litellmClient, "chatStructured", async (messages: Array<{role: string; content: string}>, schema: unknown) => {
            if (schema === quizOutputSchema) {
                return buildDailyQuizFromPrompt(messages);
            }
            if ((messages.find((message) => message.role === "user")?.content ?? "").includes("PROMPT_CONTEXT_JSON_START")) {
                return buildSingleDailyQuestionFromPrompt(messages);
            }

            return {
                title: "Guide de progression",
                description: "Synthese de progression",
                markdown: "# Progression\n\nContenu de test.",
                estimatedDurationSeconds: 240,
            };
        }),
    ];

    await initRedis();
    await clearMciGenerationQueue();
    await realtimeBus.startRedisRealtimeRelay();

    session = await registerAndSignin(context, "quiz-user");

    assert.ok(context.catalog, "Catalog fixtures are required for quiz and realtime tests");
    const setCurrent = await context.harness.requestJson(`/api/userJobs/current/${context.catalog.primaryJob.id}`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${session.accessToken}`,
        },
    });
    assert.equal(setCurrent.status, 200);
});

after(async () => {
    restoreAll(restores);
    await clearMciGenerationQueue();
    await shutdownRedis();
    await tracker.flush();
    await context.close();
});

const runScenario = async (
    t: {test: (name: string, fn: () => Promise<void>) => Promise<void>},
    scenario: string,
    fn: () => Promise<void>,
) => {
    await t.test(scenario, async () => {
        await tracker.measure(SUITE, scenario, fn);
    });
};

test("Quiz and realtime endpoints validate payloads and progression events", async (t) => {
    assert.ok(context.catalog, "Catalog fixtures are required for quiz and realtime tests");
    const catalog = context.catalog;

    let firstPositioningQuiz: any = null;
    let fifthPositioningQuiz: {quizId: string; answers: any[]} | null = null;
    let dailyQuiz: any = null;
    let currentUserJobId = "";

    await runScenario(t, "GET /api/userJobs/:jobId/quiz requires authentication", async () => {
        const response = await context.harness.requestJson(`/api/userJobs/${catalog.primaryJob.id}/quiz`);

        assert.equal(response.status, 401);
        assert.deepEqual(response.body, {code: MURYA_ERROR.AUTH_REQUIRED});
    });

    await runScenario(t, "GET /api/userJobs/:jobId/quiz returns the current POSITIONING quiz", async () => {
        const response = await context.harness.requestJson(`/api/userJobs/${catalog.primaryJob.id}/quiz`, {
            headers: {
                Authorization: `Bearer ${session.accessToken}`,
            },
        });

        assert.equal(response.status, 200);
        assert.equal(response.body?.data?.type, "POSITIONING");
        assert.ok(Array.isArray(response.body?.data?.questions));
        assert.ok(response.body.data.questions.length > 0);

        firstPositioningQuiz = response.body.data;
    });

    await runScenario(t, "POST /api/userJobs/:jobId/quiz/:quizId rejects invalid answer payloads", async () => {
        const response = await context.harness.requestJson(
            `/api/userJobs/${catalog.primaryJob.id}/quiz/${firstPositioningQuiz.id}`,
            {
                method: "POST",
                headers: jsonHeaders(session.accessToken),
                body: JSON.stringify({
                    answers: [],
                }),
            },
        );

        assert.equal(response.status, 400);
        assert.deepEqual(response.body, {code: MURYA_ERROR.INVALID_REQUEST});
    });

    await runScenario(t, "POST /api/userJobs/:jobId/quiz/:quizId returns 404 for unknown quizzes", async () => {
        const response = await context.harness.requestJson(
            `/api/userJobs/${catalog.primaryJob.id}/quiz/${randomUUID()}`,
            {
                method: "POST",
                headers: jsonHeaders(session.accessToken),
                body: JSON.stringify({
                    answers: buildQuizAnswers(firstPositioningQuiz),
                }),
            },
        );

        assert.equal(response.status, 404);
        assert.deepEqual(response.body, {code: MURYA_ERROR.NOT_FOUND});
    });

    await runScenario(t, "POST /api/userJobs/:jobId/quiz/:quizId rejects mismatched job scopes", async () => {
        const response = await context.harness.requestJson(
            `/api/userJobs/${catalog.secondaryJob.id}/quiz/${firstPositioningQuiz.id}`,
            {
                method: "POST",
                headers: jsonHeaders(session.accessToken),
                body: JSON.stringify({
                    answers: buildQuizAnswers(firstPositioningQuiz),
                }),
            },
        );

        assert.equal(response.status, 404);
        assert.deepEqual(response.body, {code: MURYA_ERROR.NOT_FOUND});
    });

    await runScenario(t, "Completing the 5 POSITIONING quizzes enqueues the DAILY quiz job and the worker persists it", async () => {
        const ledgerCountBefore = await context.prisma.currencyLedger.count({
            where: {userId: session.userId},
        });

        const realtime = await openRealtimeStream(context.harness, session.accessToken);
        try {
            for (let index = 0; index < 5; index += 1) {
                const quizResponse = await context.harness.requestJson(`/api/userJobs/${catalog.primaryJob.id}/quiz`, {
                    headers: {
                        Authorization: `Bearer ${session.accessToken}`,
                    },
                });

                assert.equal(quizResponse.status, 200);
                assert.equal(quizResponse.body?.data?.type, "POSITIONING");

                const answers = buildQuizAnswers(quizResponse.body.data);
                if (index === 4) {
                    fifthPositioningQuiz = {
                        quizId: quizResponse.body.data.id,
                        answers,
                    };
                }

                const completion = await context.harness.requestJson(
                    `/api/userJobs/${catalog.primaryJob.id}/quiz/${quizResponse.body.data.id}`,
                    {
                        method: "POST",
                        headers: jsonHeaders(session.accessToken),
                        body: JSON.stringify({answers}),
                    },
                );

                assert.equal(completion.status, 200);
                assert.equal(completion.body?.data?.status, "COMPLETED");
            }

            const currentUserJob = await context.prisma.userJob.findUnique({
                where: {
                    userId_jobId: {
                        userId: session.userId,
                        jobId: catalog.primaryJob.id,
                    },
                },
                select: {id: true},
            });
            assert.ok(currentUserJob?.id);
            currentUserJobId = currentUserJob.id;

            const completedPositionings = await context.prisma.userQuiz.count({
                where: {
                    userJobId: currentUserJob.id,
                    type: "POSITIONING",
                    status: "COMPLETED",
                },
            });
            assert.equal(completedPositionings, 5);

            const competencyCount = await context.prisma.userJobCompetency.count({
                where: {userJobId: currentUserJob.id},
            });
            assert.ok(competencyCount > 0);

            const ledgerCountAfter = await context.prisma.currencyLedger.count({
                where: {userId: session.userId},
            });
            assert.equal(ledgerCountAfter, ledgerCountBefore + 5);

            const beforeWorkerResponse = await context.harness.requestJson(`/api/userJobs/${catalog.primaryJob.id}/quiz`, {
                headers: {
                    Authorization: `Bearer ${session.accessToken}`,
                },
            });
            assert.equal(beforeWorkerResponse.status, 200);
            assert.deepEqual(beforeWorkerResponse.body, {data: null});

            const eventPromise = waitForSseEvent(
                realtime.response,
                "quiz.available",
                (event) => event?.payload?.userJobId === currentUserJob.id,
            );

            const hasPersistedDaily = await processJobsUntil(async () => {
                const assignedDaily = await context.prisma.userQuiz.findFirst({
                    where: {
                        userJobId: currentUserJob.id,
                        type: "DAILY",
                        status: "ASSIGNED",
                    },
                    select: {id: true},
                });
                return Boolean(assignedDaily?.id);
            }, 8);
            assert.equal(hasPersistedDaily, true);

            const event = await eventPromise;
            assert.equal(event?.type, "quiz.available");
            assert.equal(event?.userId, session.userId);
            assert.equal(event?.payload?.userJobId, currentUserJob.id);
            assert.equal(event?.payload?.auto_display, true);
        } finally {
            realtime.close();
        }
    });

    await runScenario(t, "Reposting a completed POSITIONING quiz stays idempotent", async () => {
        assert.ok(fifthPositioningQuiz, "Expected the fifth positioning quiz to be completed earlier");

        const ledgerCountBefore = await context.prisma.currencyLedger.count({
            where: {userId: session.userId},
        });

        const response = await context.harness.requestJson(
            `/api/userJobs/${catalog.primaryJob.id}/quiz/${fifthPositioningQuiz.quizId}`,
            {
                method: "POST",
                headers: jsonHeaders(session.accessToken),
                body: JSON.stringify({
                    answers: fifthPositioningQuiz.answers,
                }),
            },
        );

        assert.equal(response.status, 200);

        const ledgerCountAfter = await context.prisma.currencyLedger.count({
            where: {userId: session.userId},
        });
        assert.equal(ledgerCountAfter, ledgerCountBefore);
    });

    await runScenario(t, "GET /api/userJobs/:jobId/quiz returns the generated DAILY quiz after worker persistence", async () => {
        const response = await context.harness.requestJson(`/api/userJobs/${catalog.primaryJob.id}/quiz`, {
            headers: {
                Authorization: `Bearer ${session.accessToken}`,
            },
        });

        assert.equal(response.status, 200);
        assert.equal(response.body?.data?.type, "DAILY");
        dailyQuiz = response.body?.data;
    });

    await runScenario(t, "GET /api/realtime/stream requires authentication", async () => {
        const response = await fetch(`${context.harness.baseUrl}/api/realtime/stream`);
        const body = await response.text();

        assert.equal(response.status, 401);
        assert.deepEqual(JSON.parse(body), {code: MURYA_ERROR.AUTH_REQUIRED});
    });

    await runScenario(t, "POST /api/userJobs/:jobId/quiz/:quizId emits progress.updated on the realtime stream", async () => {
        assert.ok(dailyQuiz, "Expected a daily quiz to be available after positioning");

        const stream = await openRealtimeStream(context.harness, session.accessToken);
        try {
            const eventPromise = waitForSseEvent(
                stream.response,
                "progress.updated",
                (payload) => payload?.userId === session.userId,
            );

            const response = await context.harness.requestJson(
                `/api/userJobs/${catalog.primaryJob.id}/quiz/${dailyQuiz.id}`,
                {
                    method: "POST",
                    headers: jsonHeaders(session.accessToken),
                    body: JSON.stringify({
                        answers: buildQuizAnswers(dailyQuiz),
                    }),
                },
            );

            assert.equal(response.status, 200);
            const event = await eventPromise;
            assert.equal(event?.userId, session.userId);
            assert.equal(event?.type, "progress.updated");
            assert.equal(event?.payload?.quizType, "DAILY");
            assert.equal(event?.payload?.userJobId, currentUserJobId);
        } finally {
            stream.close();
        }
    });

    await runScenario(t, "GET /api/userJobs/:jobId/quiz returns data=null after the daily quiz is already done today", async () => {
        const response = await context.harness.requestJson(`/api/userJobs/${catalog.primaryJob.id}/quiz`, {
            headers: {
                Authorization: `Bearer ${session.accessToken}`,
            },
        });

        assert.equal(response.status, 200);
        assert.deepEqual(response.body, {data: null});
    });
});
