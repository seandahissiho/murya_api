import assert from "node:assert/strict";
import {after, before, test} from "node:test";
import {MURYA_ERROR} from "../../src/constants/errorCodes";
import {
    createRealIntegrationContext,
    jsonHeaders,
    type RealIntegrationContext,
} from "../test_helpers/realIntegrationContext";
import {ScenarioTimingTracker} from "../test_helpers/scenarioTimings";

process.env.NODE_ENV ??= "test";
process.env.RUN_HTTP = "false";
process.env.RUN_WORKERS = "false";

const SUITE = "auth.endpoint";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let context: RealIntegrationContext;
let tracker: ScenarioTimingTracker;

before(async () => {
    context = await createRealIntegrationContext();
    tracker = new ScenarioTimingTracker("auth.endpoint.timings.json");
});

after(async () => {
    await tracker.flush();
    await context.close();
});

const runScenario = async (t: {test: (name: string, fn: () => Promise<void>) => Promise<void>}, scenario: string, fn: () => Promise<void>) => {
    await t.test(scenario, async () => {
        await tracker.measure(SUITE, scenario, fn);
    });
};

test("Auth endpoints expose the expected contract and auth lifecycle", async (t) => {
    const email = `auth-user.${context.fixtures.namespace}@${context.fixtures.emailDomain}`;
    const password = "Passw0rd!auth";
    const profileEmail = `profile.${context.fixtures.namespace}@${context.fixtures.emailDomain}`;
    let accessToken = "";
    let refreshToken = "";
    let revokedRefreshToken = "";
    let userId = "";

    await runScenario(t, "POST /api/auth/register returns 201 and tokens", async () => {
        const response = await context.harness.requestJson("/api/auth/register", {
            method: "POST",
            headers: jsonHeaders(),
            body: JSON.stringify({
                email,
                password,
                timezone: "UTC",
            }),
        });

        assert.equal(response.status, 201);
        assert.ok(response.body?.data?.access_token);
        assert.ok(response.body?.data?.refresh_token);

        accessToken = response.body.data.access_token;
        refreshToken = response.body.data.refresh_token;

        const meResponse = await context.harness.requestJson("/api/auth/me", {
            headers: {
                Authorization: `Bearer ${accessToken}`,
            },
        });

        assert.equal(meResponse.status, 200);
        userId = meResponse.body.data.id;
        context.fixtures.trackUser(userId, email);
    });

    await runScenario(t, "POST /api/auth/register rejects duplicate email with 409", async () => {
        const response = await context.harness.requestJson("/api/auth/register", {
            method: "POST",
            headers: jsonHeaders(),
            body: JSON.stringify({
                email,
                password,
                timezone: "UTC",
            }),
        });

        assert.equal(response.status, 409);
        assert.deepEqual(response.body, {code: MURYA_ERROR.CONFLICT});
    });

    await runScenario(t, "POST /api/auth/register rejects invalid payloads", async () => {
        const response = await context.harness.requestJson("/api/auth/register", {
            method: "POST",
            headers: jsonHeaders(),
            body: JSON.stringify({}),
        });

        assert.equal(response.status, 400);
        assert.deepEqual(response.body, {code: MURYA_ERROR.INVALID_REQUEST});
    });

    await runScenario(t, "POST /api/auth/signin returns 200 and fresh tokens", async () => {
        const response = await context.harness.requestJson("/api/auth/signin", {
            method: "POST",
            headers: jsonHeaders(),
            body: JSON.stringify({
                email,
                password,
                timezone: "UTC",
            }),
        });

        assert.equal(response.status, 200);
        assert.ok(response.body?.data?.access_token);
        assert.ok(response.body?.data?.refresh_token);

        accessToken = response.body.data.access_token;
        refreshToken = response.body.data.refresh_token;
    });

    await runScenario(t, "POST /api/auth/signin rejects invalid credentials", async () => {
        const response = await context.harness.requestJson("/api/auth/signin", {
            method: "POST",
            headers: jsonHeaders(),
            body: JSON.stringify({
                email,
                password: "wrong-password",
            }),
        });

        assert.equal(response.status, 401);
        assert.deepEqual(response.body, {code: MURYA_ERROR.AUTH_INVALID_CREDENTIALS});
    });

    await runScenario(t, "POST /api/auth/signin rejects invalid payloads", async () => {
        const response = await context.harness.requestJson("/api/auth/signin", {
            method: "POST",
            headers: jsonHeaders(),
            body: JSON.stringify({email}),
        });

        assert.equal(response.status, 400);
        assert.deepEqual(response.body, {code: MURYA_ERROR.INVALID_REQUEST});
    });

    await runScenario(t, "POST /api/auth/refresh rotates refresh tokens", async () => {
        const previousRefreshToken = refreshToken;
        await sleep(1100);

        const response = await context.harness.requestJson("/api/auth/refresh", {
            method: "POST",
            headers: jsonHeaders(),
            body: JSON.stringify({
                refresh_token: previousRefreshToken,
            }),
        });

        assert.equal(response.status, 200);
        assert.ok(response.body?.data?.access_token);
        assert.ok(response.body?.data?.refresh_token);
        assert.notEqual(response.body.data.refresh_token, previousRefreshToken);

        revokedRefreshToken = previousRefreshToken;
        accessToken = response.body.data.access_token;
        refreshToken = response.body.data.refresh_token;

        const persistedUser = await context.prisma.user.findUnique({
            where: {id: userId},
            select: {refreshToken: true},
        });
        assert.equal(persistedUser?.refreshToken, refreshToken);
    });

    await runScenario(t, "POST /api/auth/refresh requires a token", async () => {
        const response = await context.harness.requestJson("/api/auth/refresh", {
            method: "POST",
            headers: jsonHeaders(),
            body: JSON.stringify({}),
        });

        assert.equal(response.status, 400);
        assert.deepEqual(response.body, {code: MURYA_ERROR.AUTH_REFRESH_TOKEN_REQUIRED});
    });

    await runScenario(t, "POST /api/auth/refresh rejects revoked refresh tokens", async () => {
        const response = await context.harness.requestJson("/api/auth/refresh", {
            method: "POST",
            headers: jsonHeaders(),
            body: JSON.stringify({
                refresh_token: revokedRefreshToken,
            }),
        });

        assert.equal(response.status, 401);
        assert.deepEqual(response.body, {code: MURYA_ERROR.AUTH_REFRESH_FAILED});
    });

    await runScenario(t, "GET /api/auth/me requires authentication", async () => {
        const response = await context.harness.requestJson("/api/auth/me");

        assert.equal(response.status, 401);
        assert.deepEqual(response.body, {code: MURYA_ERROR.AUTH_REQUIRED});
    });

    await runScenario(t, "GET /api/auth/me returns the authenticated profile", async () => {
        const response = await context.harness.requestJson("/api/auth/me", {
            headers: {
                Authorization: `Bearer ${accessToken}`,
            },
        });

        assert.equal(response.status, 200);
        assert.equal(response.body?.data?.id, userId);
        assert.equal(response.body?.data?.email, email);
        assert.equal(typeof response.body?.data?.streakDays, "number");
        assert.ok(response.body.data.streakDays >= 1);
    });

    await runScenario(t, "PUT /api/auth/me persists profile updates", async () => {
        const response = await context.harness.requestJson("/api/auth/me", {
            method: "PUT",
            headers: jsonHeaders(accessToken),
            body: JSON.stringify({
                firstname: "Endpoint",
                lastname: "Auth",
                email: profileEmail,
                genre: "MALE",
            }),
        });

        assert.equal(response.status, 200);
        assert.equal(response.body?.data?.firstname, "Endpoint");
        assert.equal(response.body?.data?.lastname, "Auth");
        assert.equal(response.body?.data?.email, profileEmail);
        assert.equal(response.body?.data?.genre, "MALE");

        const persistedUser = await context.prisma.user.findUnique({
            where: {id: userId},
            select: {
                firstname: true,
                lastname: true,
                email: true,
                genre: true,
            },
        });
        assert.equal(persistedUser?.firstname, "Endpoint");
        assert.equal(persistedUser?.lastname, "Auth");
        assert.equal(persistedUser?.email, profileEmail);
        assert.equal(persistedUser?.genre, "MALE");
    });

    await runScenario(t, "PUT /api/auth/me/language updates the preferred language", async () => {
        assert.ok(context.languageCode, "Expected at least one language in the local database");

        const response = await context.harness.requestJson("/api/auth/me/language", {
            method: "PUT",
            headers: jsonHeaders(accessToken),
            body: JSON.stringify({
                lang: context.languageCode,
            }),
        });

        assert.equal(response.status, 200);
        assert.equal(response.body?.data?.preferredLangCode, context.languageCode);
    });

    await runScenario(t, "PUT /api/auth/me/language rejects unknown language codes", async () => {
        const response = await context.harness.requestJson("/api/auth/me/language", {
            method: "PUT",
            headers: jsonHeaders(accessToken),
            body: JSON.stringify({
                lang: "zz-invalid",
            }),
        });

        assert.equal(response.status, 400);
        assert.deepEqual(response.body, {code: MURYA_ERROR.INVALID_REQUEST});
    });
});
