import assert from "node:assert/strict";
import http from "node:http";
import {after, before, test} from "node:test";
import type {Express} from "express";
import {MURYA_ERROR} from "../src/constants/errorCodes";
import {startHttpHarness, type HttpHarness, type JsonRequestResult} from "./test_helpers/httpHarness";
import {type CatalogFixture, WorkflowFixtureManager} from "./test_helpers/workflowFixtures";

process.env.NODE_ENV ??= "test";
process.env.RUN_HTTP = "false";
process.env.RUN_WORKERS = "false";

type AuthSession = {
    email: string;
    password: string;
    accessToken: string;
    refreshToken: string;
    userId: string;
};

type DailyQuizTemplate = {
    namespace: string;
    competencySlug: string;
};

let app: Express;
let harness: HttpHarness;
let prisma: typeof import("../src/config/db").prisma;
let fixtures: WorkflowFixtureManager;
let catalog: CatalogFixture;
let generatorServer: http.Server;
let generatorUrl = "";
let currentDailyTemplate: DailyQuizTemplate | null = null;
let jobUser: AuthSession;
let familyUser: AuthSession;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const withRetry = async <T>(label: string, fn: () => Promise<T>, attempts = 3): Promise<T> => {
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
            return await fn();
        } catch (error) {
            lastError = error;
            if (attempt < attempts) {
                await sleep(1000 * attempt);
            }
        }
    }
    console.error(`[workflow-test] ${label} failed after ${attempts} attempts`, lastError);
    throw lastError;
};

const reconnectPrisma = async () => {
    try {
        await prisma.$disconnect();
    } catch {
        // Ignore disconnect errors when the engine is already down.
    }
    await withRetry("prisma-connect", () => prisma.$connect());
};

const jsonHeaders = (token?: string, extra?: Record<string, string>) => ({
    "Content-Type": "application/json",
    ...(token ? {Authorization: `Bearer ${token}`} : {}),
    ...(extra ?? {}),
});

const parseJsonBody = (body: string) => {
    if (!body) {
        return null;
    }
    return JSON.parse(body);
};

const closeServer = async (server?: http.Server | null) => {
    if (!server) {
        return;
    }
    await new Promise<void>((resolve, reject) => {
        server.close((err) => {
            if (err) reject(err);
            else resolve();
        });
    });
};

const startQuizGeneratorStub = async () => {
    generatorServer = http.createServer(async (req, res) => {
        if (req.method !== "POST" || req.url !== "/generate-quiz") {
            res.statusCode = 404;
            res.end();
            return;
        }

        const chunks: Buffer[] = [];
        for await (const chunk of req) {
            chunks.push(Buffer.from(chunk));
        }
        parseJsonBody(Buffer.concat(chunks).toString("utf8"));

        if (!currentDailyTemplate) {
            res.statusCode = 500;
            res.end(JSON.stringify({error: "Daily quiz template not configured"}));
            return;
        }

        const responseBody = {
            quiz: {
                title: `${currentDailyTemplate.namespace} Daily quiz`,
                description: `${currentDailyTemplate.namespace} Daily quiz`,
                level: "EASY",
                questions: [
                    {
                        text: `${currentDailyTemplate.namespace} Daily question`,
                        competencySlug: currentDailyTemplate.competencySlug,
                        type: "single_choice",
                        difficulty: "EASY",
                        timeLimitInSeconds: 30,
                        points: 1,
                        responses: [
                            {
                                text: `${currentDailyTemplate.namespace} Daily correct`,
                                isCorrect: true,
                            },
                            {
                                text: `${currentDailyTemplate.namespace} Daily wrong`,
                                isCorrect: false,
                            },
                        ],
                    },
                ],
            },
        };

        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(responseBody));
    });

    await new Promise<void>((resolve) => {
        generatorServer.listen(0, "127.0.0.1", () => resolve());
    });

    const address = generatorServer.address();
    if (!address || typeof address === "string") {
        throw new Error("Unable to determine generator server address");
    }

    generatorUrl = `http://127.0.0.1:${address.port}`;
    process.env.QUIZ_GENERATION_URL = `${generatorUrl}`;
};

const registerAndSignin = async (label: string): Promise<AuthSession> => {
    const email = `${label}.${fixtures.namespace}@${fixtures.emailDomain}`;
    const password = `Passw0rd!${label}`;

    const registerResponse = await harness.requestJson("/api/auth/register", {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({
            email,
            password,
            timezone: "UTC",
        }),
    });
    assert.equal(registerResponse.status, 201);
    assert.ok(registerResponse.body?.data?.access_token);
    assert.ok(registerResponse.body?.data?.refresh_token);

    const signinResponse = await harness.requestJson("/api/auth/signin", {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({
            email,
            password,
            timezone: "UTC",
        }),
    });
    assert.equal(signinResponse.status, 200);
    assert.ok(signinResponse.body?.data?.access_token);
    assert.ok(signinResponse.body?.data?.refresh_token);

    const meResponse = await harness.requestJson("/api/auth/me", {
        headers: {
            Authorization: `Bearer ${signinResponse.body.data.access_token}`,
        },
    });
    assert.equal(meResponse.status, 200);
    assert.equal(meResponse.body?.data?.email, email);
    assert.equal(typeof meResponse.body?.data?.streakDays, "number");
    assert.ok(meResponse.body?.data?.streakDays >= 1);

    fixtures.trackUser(meResponse.body.data.id, email);

    return {
        email,
        password,
        accessToken: signinResponse.body.data.access_token,
        refreshToken: signinResponse.body.data.refresh_token,
        userId: meResponse.body.data.id,
    };
};

const buildQuizAnswers = (quizPayload: any) => {
    const questions = Array.isArray(quizPayload?.questions) ? quizPayload.questions : [];
    return questions.map((question: any) => {
        const correct = Array.isArray(question.responses)
            ? question.responses.find((response: any) => response.isCorrect)
            : null;
        if (!correct) {
            throw new Error(`Quiz question ${question.id} does not expose a correct response`);
        }
        return {
            questionId: question.id,
            timeToAnswer: 5,
            responseIds: [correct.id],
        };
    });
};

const waitForSseEvent = async (
    response: Response,
    expectedEvent: string,
    predicate?: (payload: any) => boolean,
    timeoutMs = 120_000,
) => {
    const reader = response.body?.getReader();
    if (!reader) {
        throw new Error("SSE response body is not readable");
    }

    const decoder = new TextDecoder();
    let buffer = "";

    const readLoop = async (): Promise<any> => {
        while (true) {
            const {value, done} = await reader.read();
            if (done) {
                throw new Error(`SSE stream closed before receiving ${expectedEvent}`);
            }

            buffer += decoder.decode(value, {stream: true});
            const chunks = buffer.split("\n\n");
            buffer = chunks.pop() ?? "";

            for (const chunk of chunks) {
                const lines = chunk
                    .split("\n")
                    .map((line) => line.trim())
                    .filter(Boolean);

                let eventName: string | null = null;
                let dataPayload: any = null;

                for (const line of lines) {
                    if (line.startsWith("event:")) {
                        eventName = line.slice("event:".length).trim();
                    }
                    if (line.startsWith("data:")) {
                        dataPayload = JSON.parse(line.slice("data:".length).trim());
                    }
                }

                if (eventName !== expectedEvent) {
                    continue;
                }

                if (!predicate || predicate(dataPayload)) {
                    return dataPayload;
                }
            }
        }
    };

    return await Promise.race([
        readLoop(),
        new Promise((_, reject) => {
            setTimeout(() => reject(new Error(`Timed out waiting for SSE event ${expectedEvent}`)), timeoutMs);
        }),
    ]);
};

const openRealtimeStream = async (token: string) => {
    const controller = new AbortController();
    const response = await fetch(`${harness.baseUrl}/api/realtime/stream`, {
        headers: {
            Authorization: `Bearer ${token}`,
        },
        signal: controller.signal,
    });
    assert.equal(response.status, 200);
    return {
        response,
        close: () => controller.abort(),
    };
};

const findOwnLeaderboardRow = (response: JsonRequestResult, userId: string) => {
    const results = response.body?.data?.results;
    assert.ok(Array.isArray(results));
    return results.find((row: any) => row.userId === userId);
};

before(async () => {
    await startQuizGeneratorStub();

    app = require("../src/index").default as Express;
    prisma = require("../src/config/db").prisma as typeof import("../src/config/db").prisma;

    harness = await startHttpHarness(app);
    fixtures = new WorkflowFixtureManager(prisma);
    await reconnectPrisma();
    await withRetry("ensure-default-role", () => fixtures.ensureDefaultRole());
    await withRetry("ensure-default-landing-modules", () => fixtures.ensureDefaultLandingModules());
    catalog = await fixtures.createCatalog();
    await fixtures.createPositioningQuestDefinitions();
});

after(async () => {
    await reconnectPrisma();
    await withRetry("workflow-cleanup", () => fixtures.cleanup());
    await harness.close();
    await closeServer(generatorServer);
    await prisma.$disconnect();
});

test("Murya backend workflow integration flows", async (t) => {
    let jobUserJobId = "";
    let familyUserJobId = "";
    let fifthPositioningQuiz: {quizId: string; answers: any[]} | null = null;

    await t.test("auth and profile flow persists real user data", async () => {
        await reconnectPrisma();
        jobUser = await registerAndSignin("job-user");
        familyUser = await registerAndSignin("family-user");

        const invalidSignin = await harness.requestJson("/api/auth/signin", {
            method: "POST",
            headers: jsonHeaders(),
            body: JSON.stringify({
                email: jobUser.email,
                password: "wrong-password",
            }),
        });
        assert.equal(invalidSignin.status, 401);
        assert.deepEqual(invalidSignin.body, {code: MURYA_ERROR.AUTH_INVALID_CREDENTIALS});

        const updateMe = await harness.requestJson("/api/auth/me", {
            method: "PUT",
            headers: jsonHeaders(jobUser.accessToken),
            body: JSON.stringify({
                firstname: "Murya",
                lastname: "Workflow",
                birthDate: "1998-04-02T00:00:00.000Z",
                genre: "MALE",
            }),
        });
        assert.equal(updateMe.status, 200);
        assert.equal(updateMe.body?.data?.firstname, "Murya");
        assert.equal(updateMe.body?.data?.lastname, "Workflow");

        const refreshedMe = await harness.requestJson("/api/auth/me", {
            headers: {
                Authorization: `Bearer ${jobUser.accessToken}`,
            },
        });
        assert.equal(refreshedMe.status, 200);
        assert.equal(refreshedMe.body?.data?.firstname, "Murya");
        assert.equal(refreshedMe.body?.data?.lastname, "Workflow");
        assert.equal(refreshedMe.body?.data?.genre, "MALE");

        const persistedUser = await prisma.user.findUnique({
            where: {id: jobUser.userId},
            select: {
                refreshToken: true,
                firstname: true,
                lastname: true,
                genre: true,
            },
        });
        assert.ok(persistedUser?.refreshToken);
        assert.equal(persistedUser?.firstname, "Murya");
        assert.equal(persistedUser?.lastname, "Workflow");
        assert.equal(persistedUser?.genre, "MALE");
    });

    await t.test("job scope flow covers current track, positioning, daily quiz, resources and progression surfaces", async () => {
        await reconnectPrisma();
        const setCurrent = await harness.requestJson(`/api/userJobs/current/${catalog.primaryJob.id}`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${jobUser.accessToken}`,
            },
        });
        assert.equal(setCurrent.status, 200);
        assert.equal(setCurrent.body?.data?.scope, "JOB");
        assert.equal(setCurrent.body?.data?.status, "CURRENT");

        const currentUserJob = await prisma.userJob.findUnique({
            where: {
                userId_jobId: {
                    userId: jobUser.userId,
                    jobId: catalog.primaryJob.id,
                },
            },
            select: {id: true, status: true},
        });
        assert.ok(currentUserJob?.id);
        assert.equal(currentUserJob?.status, "CURRENT");
        jobUserJobId = currentUserJob!.id;

        const current = await harness.requestJson("/api/userJobs/current", {
            headers: {
                Authorization: `Bearer ${jobUser.accessToken}`,
            },
        });
        assert.equal(current.status, 200);
        assert.equal(current.body?.data?.id, jobUserJobId);
        assert.equal(current.body?.data?.job?.id, catalog.primaryJob.id);

        const assignedPositioningQuizzes = await prisma.userQuiz.count({
            where: {
                userJobId: jobUserJobId,
                type: "POSITIONING",
            },
        });
        assert.equal(assignedPositioningQuizzes, 5);

        const questInstances = await prisma.userJobQuest.findMany({
            where: {userJobId: jobUserJobId},
            include: {questDefinition: {select: {code: true}}},
            orderBy: {createdAt: "asc"},
        });
        const matchingQuestInstances = questInstances.filter((quest) =>
            quest.questDefinition.code.startsWith(fixtures.namespace.toUpperCase().replace(/-/g, "_")),
        );
        assert.equal(matchingQuestInstances.length, 5);

        const ledgerCountBefore = await prisma.currencyLedger.count({
            where: {userId: jobUser.userId},
        });

        for (let index = 0; index < 5; index += 1) {
            const quizResponse = await harness.requestJson(`/api/userJobs/${catalog.primaryJob.id}/quiz`, {
                headers: {
                    Authorization: `Bearer ${jobUser.accessToken}`,
                },
            });
            assert.equal(quizResponse.status, 200);
            assert.equal(quizResponse.body?.data?.type, "POSITIONING");

            const answers = buildQuizAnswers(quizResponse.body.data);
            if (index === 4) {
                currentDailyTemplate = {
                    namespace: fixtures.namespace,
                    competencySlug: catalog.competency.slug,
                };
                fifthPositioningQuiz = {
                    quizId: quizResponse.body.data.id,
                    answers,
                };
            }

            const completion = await harness.requestJson(
                `/api/userJobs/${catalog.primaryJob.id}/quiz/${quizResponse.body.data.id}`,
                {
                    method: "POST",
                    headers: jsonHeaders(jobUser.accessToken),
                    body: JSON.stringify({answers}),
                },
            );
            assert.equal(completion.status, 200);
            assert.equal(completion.body?.data?.status, "COMPLETED");
        }

        const completedPositionings = await prisma.userQuiz.count({
            where: {
                userJobId: jobUserJobId,
                type: "POSITIONING",
                status: "COMPLETED",
            },
        });
        assert.equal(completedPositionings, 5);

        const ledgerCountAfterPositioning = await prisma.currencyLedger.count({
            where: {userId: jobUser.userId},
        });
        assert.equal(ledgerCountAfterPositioning, ledgerCountBefore + 5);

        const userJobCompetencyCount = await prisma.userJobCompetency.count({
            where: {userJobId: jobUserJobId},
        });
        const userJobKiviatCount = await prisma.userJobKiviat.count({
            where: {userJobId: jobUserJobId},
        });
        assert.ok(userJobCompetencyCount > 0);
        assert.ok(userJobKiviatCount > 0);

        const completedQuestInstances = await prisma.userJobQuest.findMany({
            where: {userJobId: jobUserJobId},
            include: {questDefinition: {select: {code: true}}},
        });
        const completedCustomQuests = completedQuestInstances.filter((quest) =>
            quest.questDefinition.code.startsWith(fixtures.namespace.toUpperCase().replace(/-/g, "_"))
            && quest.status === "COMPLETED",
        );
        assert.equal(completedCustomQuests.length, 5);

        assert.ok(fifthPositioningQuiz);
        const duplicateCompletion = await harness.requestJson(
            `/api/userJobs/${catalog.primaryJob.id}/quiz/${fifthPositioningQuiz!.quizId}`,
            {
                method: "POST",
                headers: jsonHeaders(jobUser.accessToken),
                body: JSON.stringify({answers: fifthPositioningQuiz!.answers}),
            },
        );
        assert.equal(duplicateCompletion.status, 200);

        const ledgerCountAfterDuplicate = await prisma.currencyLedger.count({
            where: {userId: jobUser.userId},
        });
        assert.equal(ledgerCountAfterDuplicate, ledgerCountAfterPositioning);

        const dailyQuizResponse = await harness.requestJson(`/api/userJobs/${catalog.primaryJob.id}/quiz`, {
            headers: {
                Authorization: `Bearer ${jobUser.accessToken}`,
            },
        });
        assert.equal(dailyQuizResponse.status, 200);
        assert.equal(dailyQuizResponse.body?.data?.type, "DAILY");

        const realtime = await openRealtimeStream(jobUser.accessToken);
        try {
            const ssePromise = waitForSseEvent(
                realtime.response,
                "progress.updated",
                (payload) => payload?.payload?.quizType === "DAILY",
            ).catch((error) => ({__error: error}));

            const dailyAnswers = buildQuizAnswers(dailyQuizResponse.body.data);
            const dailyCompletion = await harness.requestJson(
                `/api/userJobs/${catalog.primaryJob.id}/quiz/${dailyQuizResponse.body.data.id}`,
                {
                    method: "POST",
                    headers: jsonHeaders(jobUser.accessToken),
                    body: JSON.stringify({answers: dailyAnswers}),
                },
            );
            assert.equal(dailyCompletion.status, 200);
            assert.equal(dailyCompletion.body?.data?.status, "COMPLETED");

            const realtimeEvent = await ssePromise;
            if ((realtimeEvent as any)?.__error) {
                throw (realtimeEvent as any).__error;
            }
            assert.equal(realtimeEvent?.type, "progress.updated");
            assert.equal(realtimeEvent?.payload?.userJobId, jobUserJobId);
        } finally {
            realtime.close();
        }

        const noQuizToday = await harness.requestJson(`/api/userJobs/${catalog.primaryJob.id}/quiz`, {
            headers: {
                Authorization: `Bearer ${jobUser.accessToken}`,
            },
        });
        assert.equal(noQuizToday.status, 200);
        assert.equal(noQuizToday.body?.data, null);

        const resourcesBefore = await harness.requestJson(`/api/userJobs/${jobUserJobId}/resources`, {
            headers: {
                Authorization: `Bearer ${jobUser.accessToken}`,
            },
        });
        assert.equal(resourcesBefore.status, 200);
        assert.ok(Array.isArray(resourcesBefore.body?.data));
        const listedResource = resourcesBefore.body.data.find((resource: any) => resource.id === catalog.jobResource.id);
        assert.ok(listedResource);
        assert.equal(listedResource.userState, null);

        const unauthorizedResources = await harness.requestJson(`/api/userJobs/${jobUserJobId}/resources`, {
            headers: {
                Authorization: `Bearer ${familyUser.accessToken}`,
            },
        });
        assert.equal(unauthorizedResources.status, 404);
        assert.deepEqual(unauthorizedResources.body, {code: MURYA_ERROR.NOT_FOUND});

        const openResource = await harness.requestJson(`/api/resources/${catalog.jobResource.id}/open`, {
            method: "POST",
            headers: jsonHeaders(jobUser.accessToken),
            body: JSON.stringify({timezone: "UTC"}),
        });
        assert.equal(openResource.status, 200);

        const readResource = await harness.requestJson(`/api/resources/${catalog.jobResource.id}/read`, {
            method: "POST",
            headers: jsonHeaders(jobUser.accessToken),
            body: JSON.stringify({timezone: "UTC", progress: 0.75}),
        });
        assert.equal(readResource.status, 200);

        const likeResource = await harness.requestJson(`/api/resources/${catalog.jobResource.id}/like`, {
            method: "POST",
            headers: jsonHeaders(jobUser.accessToken),
            body: JSON.stringify({timezone: "UTC", like: true}),
        });
        assert.equal(likeResource.status, 200);

        const persistedUserResource = await prisma.userLearningResource.findUnique({
            where: {
                userId_resourceId: {
                    userId: jobUser.userId,
                    resourceId: catalog.jobResource.id,
                },
            },
            select: {
                openedAt: true,
                readAt: true,
                isLikedAt: true,
                progress: true,
                viewsCount: true,
            },
        });
        assert.ok(persistedUserResource?.openedAt);
        assert.ok(persistedUserResource?.readAt);
        assert.ok(persistedUserResource?.isLikedAt);
        assert.equal(persistedUserResource?.progress, 0.75);
        assert.ok((persistedUserResource?.viewsCount ?? 0) >= 2);

        const resourcesAfter = await harness.requestJson(`/api/userJobs/${jobUserJobId}/resources`, {
            headers: {
                Authorization: `Bearer ${jobUser.accessToken}`,
            },
        });
        assert.equal(resourcesAfter.status, 200);
        const updatedResource = resourcesAfter.body.data.find((resource: any) => resource.id === catalog.jobResource.id);
        assert.ok(updatedResource?.userState);
        assert.equal(updatedResource.userState.progress, 0.75);
        assert.ok(updatedResource.userState.openedAt);
        assert.ok(updatedResource.userState.readAt);
        assert.ok(updatedResource.userState.isLikedAt);

        const competencyProfile = await harness.requestJson(
            `/api/userJobs/${jobUserJobId}/competenciesProfile`,
            {
                headers: {
                    Authorization: `Bearer ${jobUser.accessToken}`,
                },
            },
        );
        assert.equal(competencyProfile.status, 200);
        assert.ok(competencyProfile.body?.data?.summary?.totalCompetencies > 0);
        assert.ok(Array.isArray(competencyProfile.body?.data?.competencies));
        assert.ok(competencyProfile.body?.data?.competencies.length > 0);

        const previewProfile = await harness.requestJson(
            `/api/userJobs/${jobUserJobId}/previewCompetencyProfile`,
            {
                headers: {
                    Authorization: `Bearer ${jobUser.accessToken}`,
                },
            },
        );
        assert.equal(previewProfile.status, 200);
        assert.equal(previewProfile.body?.data?.user?.id, jobUser.userId);
        assert.ok(Array.isArray(previewProfile.body?.data?.kiviats?.userJob));
        assert.ok(previewProfile.body?.data?.kiviats?.userJob.length > 0);
        assert.equal(previewProfile.body?.data?.ranking?.me?.userJobId, jobUserJobId);

        const leaderboard = await harness.requestJson(`/api/userJobs/leaderboard/job/${catalog.primaryJob.id}`, {
            headers: {
                Authorization: `Bearer ${jobUser.accessToken}`,
            },
        });
        assert.equal(leaderboard.status, 200);
        const ownRow = findOwnLeaderboardRow(leaderboard, jobUser.userId);
        assert.ok(ownRow);
        assert.ok(ownRow.completedQuizzes >= 6);
        assert.ok(ownRow.diamonds > 0);
    });

    await t.test("job family flow keeps one current track and validates selected jobs", async () => {
        await reconnectPrisma();
        const setFamily = await harness.requestJson(`/api/userJobs/current/family/${catalog.jobFamily.id}`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${familyUser.accessToken}`,
            },
        });
        assert.equal(setFamily.status, 200);
        assert.equal(setFamily.body?.data?.scope, "JOB_FAMILY");

        const familyCurrent = await harness.requestJson("/api/userJobs/current", {
            headers: {
                Authorization: `Bearer ${familyUser.accessToken}`,
            },
        });
        assert.equal(familyCurrent.status, 200);
        assert.equal(familyCurrent.body?.data?.scope, "JOB_FAMILY");
        assert.equal(familyCurrent.body?.data?.jobFamily?.id, catalog.jobFamily.id);
        assert.ok(Array.isArray(familyCurrent.body?.data?.selectedJobs));
        assert.equal(familyCurrent.body?.data?.selectedJobs.length, 2);
        familyUserJobId = familyCurrent.body.data.id;

        const currentCount = await prisma.userJob.count({
            where: {
                userId: familyUser.userId,
                status: "CURRENT",
            },
        });
        assert.equal(currentCount, 1);

        const emptySelection = await harness.requestJson(`/api/userJobs/${familyUserJobId}/selected-jobs`, {
            method: "PUT",
            headers: jsonHeaders(familyUser.accessToken),
            body: JSON.stringify({selectedJobIds: []}),
        });
        assert.equal(emptySelection.status, 400);
        assert.deepEqual(emptySelection.body, {code: MURYA_ERROR.INVALID_REQUEST});

        const updateSelection = await harness.requestJson(`/api/userJobs/${familyUserJobId}/selected-jobs`, {
            method: "PUT",
            headers: jsonHeaders(familyUser.accessToken),
            body: JSON.stringify({selectedJobIds: [catalog.secondaryJob.id]}),
        });
        assert.equal(updateSelection.status, 200);
        assert.ok(Array.isArray(updateSelection.body?.data));
        assert.equal(
            updateSelection.body.data.filter((selection: any) => selection.isSelected).length,
            1,
        );

        const refreshedCurrent = await harness.requestJson("/api/userJobs/current", {
            headers: {
                Authorization: `Bearer ${familyUser.accessToken}`,
            },
        });
        assert.equal(refreshedCurrent.status, 200);
        const selectedJobs = refreshedCurrent.body?.data?.selectedJobs ?? [];
        assert.equal(selectedJobs.filter((selection: any) => selection.isSelected).length, 1);
        assert.equal(
            selectedJobs.find((selection: any) => selection.isSelected)?.job?.id,
            catalog.secondaryJob.id,
        );
    });

    await t.test("landing modules flow auto-provisions defaults, reorders modules and exposes audit events", async () => {
        await reconnectPrisma();
        const initialLanding = await harness.requestJson(`/api/users/${jobUser.userId}/landing-modules`, {
            headers: {
                Authorization: `Bearer ${jobUser.accessToken}`,
            },
        });
        assert.equal(initialLanding.status, 200);
        assert.ok(Array.isArray(initialLanding.body?.data));
        assert.equal(initialLanding.body.data.length, 3);

        const addedModule = await harness.requestJson(`/api/users/${jobUser.userId}/landing-modules`, {
            method: "POST",
            headers: jsonHeaders(jobUser.accessToken),
            body: JSON.stringify({
                moduleId: catalog.extraModule.id,
                order: 4,
            }),
        });
        assert.equal(addedModule.status, 200);
        assert.equal(addedModule.body?.moduleId, catalog.extraModule.id);

        const landingWithExtra = await harness.requestJson(`/api/users/${jobUser.userId}/landing-modules`, {
            headers: {
                Authorization: `Bearer ${jobUser.accessToken}`,
            },
        });
        assert.equal(landingWithExtra.status, 200);
        assert.equal(landingWithExtra.body.data.length, 4);

        const reordered = landingWithExtra.body.data.map((item: any, index: number, items: any[]) => ({
            moduleId: item.moduleId,
            order: items.length - index,
        }));

        const reorderResponse = await harness.requestJson(`/api/users/${jobUser.userId}/landing-modules/order`, {
            method: "PUT",
            headers: jsonHeaders(jobUser.accessToken),
            body: JSON.stringify({orders: reordered}),
        });
        assert.equal(reorderResponse.status, 200);
        assert.equal(reorderResponse.body?.updated, 4);

        const removedModule = await harness.requestJson(
            `/api/users/${jobUser.userId}/landing-modules/${catalog.extraModule.id}`,
            {
                method: "DELETE",
                headers: {
                    Authorization: `Bearer ${jobUser.accessToken}`,
                },
            },
        );
        assert.equal(removedModule.status, 200);
        assert.equal(removedModule.body?.moduleId, catalog.extraModule.id);

        const landingAfterRemove = await harness.requestJson(`/api/users/${jobUser.userId}/landing-modules`, {
            headers: {
                Authorization: `Bearer ${jobUser.accessToken}`,
            },
        });
        assert.equal(landingAfterRemove.status, 200);
        assert.equal(landingAfterRemove.body.data.length, 3);
        assert.equal(
            landingAfterRemove.body.data.some((item: any) => item.moduleId === catalog.extraModule.id),
            false,
        );

        const audit = await harness.requestJson(`/api/users/${jobUser.userId}/landing-modules/audit`, {
            headers: {
                Authorization: `Bearer ${jobUser.accessToken}`,
            },
        });
        assert.equal(audit.status, 200);
        assert.ok(Array.isArray(audit.body?.events));
        const extraModuleEvents = audit.body.events.filter((event: any) => event.moduleId === catalog.extraModule.id);
        assert.ok(extraModuleEvents.some((event: any) => event.action === "ADD"));
        assert.ok(extraModuleEvents.some((event: any) => event.action === "REMOVE"));
    });
});
