import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {after, before, test} from "node:test";
import {MURYA_ERROR} from "../../src/constants/errorCodes";
import {clearMciGenerationQueue, initRedis, shutdownRedis} from "../../src/config/redis";
import {litellmClient} from "../../src/mci/llm/litellm-adapter";
import {processNextMciJob} from "../../src/mci/workers/mci.worker";
import {realtimeBus} from "../../src/realtime/realtimeBus";
import {RESOURCE_GENERATION_COSTS} from "../../src/services/resource_generation.service";
import {applyDiamondsLedgerDelta, getDiamondsBalance} from "../../src/utils/currencyLedger";
import {
    createRealIntegrationContext,
    jsonHeaders,
    openRealtimeStream,
    registerAndSignin,
    type AuthSession,
    type RealIntegrationContext,
    waitForSseEvent,
} from "../test_helpers/realIntegrationContext";

const kbSearch = require("../../src/mci/kb/searchInKB") as typeof import("../../src/mci/kb/searchInKB");

process.env.NODE_ENV ??= "test";
process.env.RUN_HTTP = "false";
process.env.RUN_WORKERS = "false";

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

let context: RealIntegrationContext;
let session: AuthSession;
let userJobId = "";

before(async () => {
    context = await createRealIntegrationContext({
        createCatalog: true,
    });
    await initRedis();
    await clearMciGenerationQueue();
    await realtimeBus.startRedisRealtimeRelay();

    session = await registerAndSignin(context, "resource-e2e");
    assert.ok(context.catalog, "Catalog fixtures are required for on-demand resource generation tests");

    await applyDiamondsLedgerDelta(context.prisma, {
        userId: session.userId,
        delta: 5_000,
        reason: "TEST_RESOURCE_GENERATION_SEED",
        refType: "IntegrationTest",
        refId: randomUUID(),
    });

    const setCurrent = await context.harness.requestJson(`/api/userJobs/current/${context.catalog.primaryJob.id}`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${session.accessToken}`,
        },
    });
    assert.equal(setCurrent.status, 200);
    userJobId = setCurrent.body?.data?.id ?? "";
    assert.ok(userJobId);
});

after(async () => {
    await clearMciGenerationQueue();
    await shutdownRedis();
    await context.close();
});

test("On-demand article generation completes through Redis, worker processing, persistence and SSE", async () => {
    const restores = [
        patch(kbSearch, "searchInKB", async () => []),
        patch(litellmClient, "chatStructured", async () => ({
            title: "Guide SQL pratique",
            description: "Une synthese actionnable pour progresser sur SQL.",
            markdown: "# SQL\n\nApprends a structurer tes requetes.",
            estimatedDurationSeconds: 240,
        })),
    ];

    const stream = await openRealtimeStream(context.harness, session.accessToken);
    try {
        const idempotencyKey = `resource-e2e-${Date.now()}`;
        const response = await context.harness.requestJson("/api/resources/generate", {
            method: "POST",
            headers: jsonHeaders(session.accessToken, {
                "Idempotency-Key": idempotencyKey,
            }),
            body: JSON.stringify({
                type: "article",
                topic: "SQL joins",
                level: "beginner",
            }),
        });

        assert.equal(response.status, 202);
        assert.equal(response.body?.status, "QUEUED");
        assert.equal(response.body?.userJobId, userJobId);
        assert.equal(response.body?.costDiamonds, RESOURCE_GENERATION_COSTS.article);
        assert.ok(typeof response.body?.requestId === "string");
        assert.equal(response.body?.wallet?.diamonds, 4_000);

        const requestId = response.body.requestId as string;
        const eventPromise = waitForSseEvent(
            stream.response,
            "content.available",
            (event) => event?.payload?.requestId === requestId,
        );

        const processed = await processNextMciJob(1);
        assert.equal(processed, true);

        const event = await eventPromise;
        assert.equal(event?.type, "content.available");
        assert.equal(event?.userId, session.userId);
        assert.equal(event?.payload?.requestId, requestId);
        assert.equal(event?.payload?.userJobId, userJobId);
        assert.equal(event?.payload?.auto_display, true);

        const persistedRequest = await context.prisma.resourceGenerationRequest.findUnique({
            where: {id: requestId},
            select: {
                id: true,
                status: true,
                resourceId: true,
                errorCode: true,
                errorMessage: true,
                refunded: true,
            },
        });
        assert.equal(persistedRequest?.status, "COMPLETED");
        assert.ok(persistedRequest?.resourceId);
        assert.equal(persistedRequest?.refunded, false);
        assert.equal(persistedRequest?.errorCode, null);
        assert.equal(persistedRequest?.errorMessage, null);

        const persistedResource = await context.prisma.learningResource.findUnique({
            where: {id: persistedRequest?.resourceId ?? ""},
            select: {
                id: true,
                userJobId: true,
                type: true,
                source: true,
                title: true,
                description: true,
                content: true,
                metadata: true,
            },
        });
        assert.ok(persistedResource);
        assert.equal(persistedResource?.userJobId, userJobId);
        assert.equal(persistedResource?.type, "ARTICLE");
        assert.equal(persistedResource?.source, "AI_GENERATED");
        assert.equal(persistedResource?.title, "Guide SQL pratique");
        assert.equal(
            (persistedResource?.metadata as Record<string, unknown> | null)?.generationRequestId,
            requestId,
        );

        const statusResponse = await context.harness.requestJson(`/api/resources/generations/${requestId}`, {
            headers: {
                Authorization: `Bearer ${session.accessToken}`,
            },
        });
        assert.equal(statusResponse.status, 200);
        assert.equal(statusResponse.body?.status, "COMPLETED");
        assert.equal(statusResponse.body?.resourceId, persistedResource?.id);

        const walletBalance = await getDiamondsBalance(context.prisma, session.userId);
        assert.equal(walletBalance, 4_000);
    } finally {
        stream.close();
        restoreAll(restores);
    }
});

test("On-demand generation status remains protected by authentication", async () => {
    const response = await context.harness.requestJson("/api/resources/generations/unknown-request");

    assert.equal(response.status, 401);
    assert.deepEqual(response.body, {code: MURYA_ERROR.AUTH_REQUIRED});
});
