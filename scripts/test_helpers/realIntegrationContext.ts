import assert from "node:assert/strict";
import http from "node:http";
import type {Express} from "express";
import {startHttpHarness, type HttpHarness} from "./httpHarness";
import {type CatalogFixture, WorkflowFixtureManager} from "./workflowFixtures";

export type AuthSession = {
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

type CreateRealIntegrationContextOptions = {
    namespace?: string;
    createCatalog?: boolean;
    createPositioningQuests?: boolean;
    withQuizGenerator?: boolean;
};

export type RealIntegrationContext = {
    app: Express;
    harness: HttpHarness;
    prisma: typeof import("../../src/config/db").prisma;
    fixtures: WorkflowFixtureManager;
    catalog: CatalogFixture | null;
    languageCode: string | null;
    reconnectPrisma: () => Promise<void>;
    setDailyTemplate: (template: DailyQuizTemplate | null) => void;
    close: () => Promise<void>;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const withRetry = async <T>(label: string, fn: () => Promise<T>, attempts = 3): Promise<T> => {
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
            return await fn();
        } catch (error) {
            lastError = error;
            if (attempt < attempts) {
                await sleep(250 * attempt);
            }
        }
    }
    console.error(`[integration-test] ${label} failed after ${attempts} attempts`, lastError);
    throw lastError;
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

const startQuizGeneratorStub = async (
    getDailyTemplate: () => DailyQuizTemplate | null,
) => {
    const generatorServer = http.createServer(async (req, res) => {
        if (req.method !== "POST" || req.url !== "/generate-quiz") {
            res.statusCode = 404;
            res.end();
            return;
        }

        const template = getDailyTemplate();
        if (!template) {
            res.statusCode = 500;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({error: "Daily quiz template not configured"}));
            return;
        }

        const responseBody = {
            quiz: {
                title: `${template.namespace} Daily quiz`,
                description: `${template.namespace} Daily quiz`,
                level: "EASY",
                questions: [
                    {
                        text: `${template.namespace} Daily question`,
                        competencySlug: template.competencySlug,
                        type: "single_choice",
                        difficulty: "EASY",
                        timeLimitInSeconds: 30,
                        points: 1,
                        responses: [
                            {
                                text: `${template.namespace} Daily correct`,
                                isCorrect: true,
                            },
                            {
                                text: `${template.namespace} Daily wrong`,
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
        throw new Error("Unable to determine quiz generator stub address");
    }

    process.env.QUIZ_GENERATION_URL = `http://127.0.0.1:${address.port}`;
    return generatorServer;
};

export const createRealIntegrationContext = async (
    options: CreateRealIntegrationContextOptions = {},
): Promise<RealIntegrationContext> => {
    let currentDailyTemplate: DailyQuizTemplate | null = null;
    const generatorServer = options.withQuizGenerator
        ? await startQuizGeneratorStub(() => currentDailyTemplate)
        : null;

    const app = require("../../src/index").default as Express;
    const prisma = require("../../src/config/db").prisma as typeof import("../../src/config/db").prisma;

    const reconnectPrisma = async () => {
        try {
            await prisma.$disconnect();
        } catch {
            // Ignore disconnect failures when the engine is already stopped.
        }
        await withRetry("prisma-connect", () => prisma.$connect());
    };

    const harness = await startHttpHarness(app);
    const fixtures = new WorkflowFixtureManager(prisma, options.namespace);

    await reconnectPrisma();
    await withRetry("ensure-default-role", () => fixtures.ensureDefaultRole());
    await withRetry("ensure-default-landing-modules", () => fixtures.ensureDefaultLandingModules());

    const catalog = options.createCatalog
        ? await withRetry("create-catalog", () => fixtures.createCatalog())
        : null;

    if (options.createPositioningQuests) {
        await withRetry("create-positioning-quests", () => fixtures.createPositioningQuestDefinitions());
    }

    const language = await prisma.language.findFirst({
        orderBy: {code: "asc"},
        select: {code: true},
    });

    return {
        app,
        harness,
        prisma,
        fixtures,
        catalog,
        languageCode: language?.code ?? null,
        reconnectPrisma,
        setDailyTemplate(template) {
            currentDailyTemplate = template;
        },
        async close() {
            await reconnectPrisma();
            await withRetry("workflow-cleanup", () => fixtures.cleanup());
            await harness.close();
            await closeServer(generatorServer);
            await prisma.$disconnect();
        },
    };
};

export const jsonHeaders = (token?: string, extra?: Record<string, string>) => ({
    "Content-Type": "application/json",
    ...(token ? {Authorization: `Bearer ${token}`} : {}),
    ...(extra ?? {}),
});

export const registerAndSignin = async (
    context: RealIntegrationContext,
    label: string,
): Promise<AuthSession> => {
    const email = `${label}.${context.fixtures.namespace}@${context.fixtures.emailDomain}`;
    const password = `Passw0rd!${label}`;

    const registerResponse = await context.harness.requestJson("/api/auth/register", {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({
            email,
            password,
            timezone: "UTC",
        }),
    });
    assert.equal(registerResponse.status, 201);

    const signinResponse = await context.harness.requestJson("/api/auth/signin", {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({
            email,
            password,
            timezone: "UTC",
        }),
    });
    assert.equal(signinResponse.status, 200);

    const meResponse = await context.harness.requestJson("/api/auth/me", {
        headers: {
            Authorization: `Bearer ${signinResponse.body.data.access_token}`,
        },
    });
    assert.equal(meResponse.status, 200);
    context.fixtures.trackUser(meResponse.body.data.id, email);

    return {
        email,
        password,
        accessToken: signinResponse.body.data.access_token,
        refreshToken: signinResponse.body.data.refresh_token,
        userId: meResponse.body.data.id,
    };
};

export const buildQuizAnswers = (quizPayload: any) => {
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

export const openRealtimeStream = async (harness: HttpHarness, token: string) => {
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

export const waitForSseEvent = async (
    response: Response,
    expectedEvent: string,
    predicate?: (payload: any) => boolean,
    timeoutMs = 15_000,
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
