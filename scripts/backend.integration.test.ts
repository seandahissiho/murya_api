import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test, {after, before} from "node:test";
import type {Express} from "express";
import {permissions_action, permissions_entity, RewardFulfillmentMode, RewardPurchaseStatus} from "@prisma/client";
import {MURYA_ERROR} from "../src/constants/errorCodes";
import {startHttpHarness, type HttpHarness} from "./test_helpers/httpHarness";

process.env.NODE_ENV ??= "test";
process.env.RUN_HTTP = "false";
process.env.RUN_WORKERS = "false";

const app = require("../src/index").default as Express;
const moduleService = require("../src/services/modules.services") as typeof import("../src/services/modules.services");
const rewardsService = require("../src/services/rewards.services") as typeof import("../src/services/rewards.services");
const resourceGenerationService = require("../src/services/resource_generation.service") as typeof import("../src/services/resource_generation.service");
const resourceService = require("../src/services/resources.services") as typeof import("../src/services/resources.services");
const jobsService = require("../src/services/jobs.services") as typeof import("../src/services/jobs.services");
const searchService = require("../src/services/search.services") as typeof import("../src/services/search.services");
const uploadService = require("../src/services/upload.services") as typeof import("../src/services/upload.services");
const auditLogService = require("../src/services/audit_logs.services") as typeof import("../src/services/audit_logs.services");
const serviceErrorUtils = require("../src/utils/serviceError") as typeof import("../src/utils/serviceError");
const db = require("../src/config/db") as typeof import("../src/config/db");
const jwt = require("jsonwebtoken") as typeof import("jsonwebtoken");
const currencyLedger = require("../src/utils/currencyLedger") as typeof import("../src/utils/currencyLedger");
const rewardsUtils = require("../src/utils/rewards") as typeof import("../src/utils/rewards");
const translate = require("../src/i18n/translate") as typeof import("../src/i18n/translate");

type RestoreFn = () => void;

type AuditCall = {
    actorUserId: string | null;
    actorRoleId: string | null;
    isAdmin: boolean | null;
    method: string;
    path: string;
    route: string | null;
    statusCode: number;
};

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

const createAuthPatches = (overrides: Partial<{
    userId: string;
    roleId: string;
    isAdmin: boolean;
    isActive: boolean;
}> = {}) => {
    const userId = overrides.userId ?? "user-1";
    const roleId = overrides.roleId ?? "role-1";
    const isAdmin = overrides.isAdmin ?? false;
    const isActive = overrides.isActive ?? true;

    return [
        patch(jwt, "verify", () => ({userId, userRole: roleId})),
        patch(db.prisma.user, "findUnique", async () => ({
            id: userId,
            roleId,
            isAdmin,
            isActive,
            preferredLangCode: "fr",
            companies: [{companyId: "company-1"}],
            role: {
                id: roleId,
                permissions: [
                    {entity: permissions_entity.USER, action: permissions_action.READ},
                    {entity: permissions_entity.USER, action: permissions_action.UPDATE},
                ],
            },
        })),
    ];
};

const createPurchaseTx = () => ({
    rewardPurchase: {
        findUnique: async () => null,
        create: async () => ({
            id: "purchase-1",
            status: RewardPurchaseStatus.READY,
            totalCostDiamonds: 60,
            voucherCode: "MURYA-FIXED",
            voucherLink: null,
            reward: {
                id: "reward-1",
                title: "Reward title",
                fulfillmentMode: RewardFulfillmentMode.LOCAL,
                providerKey: null,
                externalProductId: null,
            },
        }),
    },
    reward: {
        findUnique: async () => ({
            id: "reward-1",
            title: "Reward title",
            costDiamonds: 30,
            remainingStock: 5,
            isActive: true,
            visibleFrom: null,
            visibleTo: null,
            fulfillmentMode: RewardFulfillmentMode.LOCAL,
            providerKey: null,
            externalProductId: null,
        }),
        updateMany: async () => ({count: 1}),
    },
    user: {
        findUnique: async () => ({id: "user-1"}),
    },
});

let harness: HttpHarness;

before(async () => {
    harness = await startHttpHarness(app);
});

after(async () => {
    await harness.close();
});

const requestJson = async (path: string, init?: RequestInit) => {
    const response = await harness.requestJson(path, init);
    return {
        status: response.status,
        body: response.body,
    };
};

const withEnv = async (name: string, value: string | undefined, run: () => Promise<void>) => {
    const previous = process.env[name];
    if (value === undefined) {
        delete process.env[name];
    } else {
        process.env[name] = value;
    }

    try {
        await run();
    } finally {
        if (previous === undefined) {
            delete process.env[name];
        } else {
            process.env[name] = previous;
        }
    }
};

test("GET /api/modules rejects invalid limit values", async () => {
    const response = await requestJson("/api/modules?limit=0");

    assert.equal(response.status, 400);
    assert.deepEqual(response.body, {code: MURYA_ERROR.INVALID_REQUEST});
});

test("GET /api/modules returns translated data in the requested language", async () => {
    const moduleRow = {
        id: "module-1",
        slug: "daily-quiz",
        name: "Daily quiz",
        description: "Take your daily quiz",
        status: "ACTIVE",
        visibility: "PUBLIC",
        defaultOnLanding: true,
        createdAt: new Date("2026-03-16T00:00:00.000Z"),
        updatedAt: new Date("2026-03-16T00:00:00.000Z"),
    };
    const restores = [
        patch(db.prisma.module, "findMany", async () => [moduleRow]),
        patch(db.prisma.translation, "findMany", async ({where}: any) => {
            if (where?.langCode === "fr") {
                return [
                    {field: "name", value: "Quiz du jour"},
                    {field: "description", value: "Passe ton quiz du jour"},
                ];
            }

            if (where?.langCode === "en") {
                return [
                    {field: "name", value: "Daily quiz"},
                    {field: "description", value: "Take your daily quiz"},
                ];
            }

            return [];
        }),
    ];

    try {
        const frenchResponse = await requestJson("/api/modules?include=full", {
            headers: {
                "Accept-Language": "fr-FR,fr;q=0.9",
            },
        });
        const englishResponse = await requestJson("/api/modules?include=full", {
            headers: {
                "Accept-Language": "en-US,en;q=0.9",
            },
        });

        assert.equal(frenchResponse.status, 200);
        assert.equal(frenchResponse.body.data[0].name, "Quiz du jour");
        assert.equal(frenchResponse.body.data[0].description, "Passe ton quiz du jour");

        assert.equal(englishResponse.status, 200);
        assert.equal(englishResponse.body.data[0].name, "Daily quiz");
        assert.equal(englishResponse.body.data[0].description, "Take your daily quiz");
    } finally {
        restoreAll(restores);
    }
});

test("GET /api/users/:userId/modules requires authentication", async () => {
    const response = await requestJson("/api/users/user-1/modules");

    assert.equal(response.status, 401);
    assert.deepEqual(response.body, {code: MURYA_ERROR.AUTH_REQUIRED});
});

test("GET /api/users/:userId/modules returns data for the authenticated user", async () => {
    const restores = [
        ...createAuthPatches(),
        patch(moduleService, "ensureUserExists", async () => undefined),
        patch(moduleService, "listUserModules", async () => [
            {
                moduleId: "module-1",
                status: "NOT_STARTED",
                createdAt: new Date("2026-03-16T00:00:00.000Z"),
                updatedAt: new Date("2026-03-16T00:00:00.000Z"),
            },
        ]),
    ];

    try {
        const response = await requestJson("/api/users/user-1/modules", {
            headers: {
                Authorization: "Bearer signed-token",
            },
        });

        assert.equal(response.status, 200);
        assert.deepEqual(response.body, {
            data: [
                {
                    moduleId: "module-1",
                    status: "NOT_STARTED",
                    createdAt: "2026-03-16T00:00:00.000Z",
                    updatedAt: "2026-03-16T00:00:00.000Z",
                },
            ],
        });
    } finally {
        restoreAll(restores);
    }
});

test("GET /api/users/:userId/modules rejects cross-user access for non-admin actors", async () => {
    const restores = createAuthPatches({userId: "user-1", isAdmin: false});

    try {
        const response = await requestJson("/api/users/other-user/modules", {
            headers: {
                Authorization: "Bearer signed-token",
            },
        });

        assert.equal(response.status, 403);
        assert.deepEqual(response.body, {code: MURYA_ERROR.FORBIDDEN});
    } finally {
        restoreAll(restores);
    }
});

test("POST /api/jobs requires admin authentication or a valid internal API key", async () => {
    const response = await requestJson("/api/jobs", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
        },
        body: JSON.stringify({jobTitle: "Data Analyst"}),
    });

    assert.equal(response.status, 401);
    assert.deepEqual(response.body, {code: MURYA_ERROR.AUTH_REQUIRED});
});

test("POST /api/jobs rejects authenticated non-admin actors", async () => {
    const restores = createAuthPatches({isAdmin: false});

    try {
        const response = await requestJson("/api/jobs", {
            method: "POST",
            headers: {
                Authorization: "Bearer signed-token",
                "Content-Type": "application/json",
            },
            body: JSON.stringify({jobTitle: "Data Analyst"}),
        });

        assert.equal(response.status, 403);
        assert.deepEqual(response.body, {code: MURYA_ERROR.FORBIDDEN});
    } finally {
        restoreAll(restores);
    }
});

test("POST /api/jobs returns 400 when job import violates the daily competency minimum", async () => {
    const restores = [
        patch(jobsService, "createJobWithCompetencies", async () => {
            throw new serviceErrorUtils.ServiceError(
                "A job must expose at least 10 unique competencies to support daily quiz generation",
                400,
                MURYA_ERROR.INVALID_REQUEST,
            );
        }),
    ];

    try {
        await withEnv("MURYA_API_KEY", "integration-key", async () => {
            const response = await requestJson("/api/jobs", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "x-api-key": "integration-key",
                },
                body: JSON.stringify({jobTitle: "Data Analyst"}),
            });

            assert.equal(response.status, 400);
            assert.deepEqual(response.body, {code: MURYA_ERROR.INVALID_REQUEST});
        });
    } finally {
        restoreAll(restores);
    }
});

test("POST /api/jobs/:slug/positioning-quizzes accepts a valid internal API key", async () => {
    const restores = [
        patch(jobsService, "savePositioningQuizzesForJob", async (payload: any) => ({
            slug: payload.slug,
            imported: true,
        })),
    ];

    try {
        await withEnv("MURYA_API_KEY", "integration-key", async () => {
            const response = await requestJson("/api/jobs/data-analyst/positioning-quizzes", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "x-api-key": "integration-key",
                },
                body: JSON.stringify({jobTitle: "Data Analyst"}),
            });

            assert.equal(response.status, 201);
            assert.deepEqual(response.body, {
                data: {
                    slug: "data-analyst",
                    imported: true,
                },
            });
        });
    } finally {
        restoreAll(restores);
    }
});

test("POST /api/jobFamilies/:slug/positioning-quizzes accepts admin authentication", async () => {
    const restores = [
        ...createAuthPatches({isAdmin: true}),
        patch(jobsService, "savePositioningQuizzesForJobFamily", async (payload: any) => ({
            slug: payload.slug,
            imported: true,
        })),
    ];

    try {
        const response = await requestJson("/api/jobFamilies/data-family/positioning-quizzes", {
            method: "POST",
            headers: {
                Authorization: "Bearer signed-token",
                "Content-Type": "application/json",
            },
            body: JSON.stringify({jobTitle: "Data Family"}),
        });

        assert.equal(response.status, 201);
        assert.deepEqual(response.body, {
            data: {
                slug: "data-family",
                imported: true,
            },
        });
    } finally {
        restoreAll(restores);
    }
});

test("POST /api/resources/:id/open returns NOT_FOUND when the resource service reports a missing resource", async () => {
    const restores = [
        ...createAuthPatches(),
        patch(resourceService, "openResource", async () => {
            throw new serviceErrorUtils.ServiceError("missing", 404, MURYA_ERROR.NOT_FOUND);
        }),
    ];

    try {
        const response = await requestJson("/api/resources/resource-1/open", {
            method: "POST",
            headers: {
                Authorization: "Bearer signed-token",
                "Content-Type": "application/json",
            },
            body: JSON.stringify({}),
        });

        assert.equal(response.status, 404);
        assert.deepEqual(response.body, {code: MURYA_ERROR.NOT_FOUND});
    } finally {
        restoreAll(restores);
    }
});

test("POST /api/resources/:id/collect returns FORBIDDEN when the resource service denies access", async () => {
    const restores = [
        ...createAuthPatches(),
        patch(resourceService, "collectResource", async () => {
            throw new serviceErrorUtils.ServiceError("forbidden", 403, MURYA_ERROR.FORBIDDEN);
        }),
    ];

    try {
        const response = await requestJson("/api/resources/resource-1/collect", {
            method: "POST",
            headers: {
                Authorization: "Bearer signed-token",
                "Content-Type": "application/json",
            },
            body: JSON.stringify({}),
        });

        assert.equal(response.status, 403);
        assert.deepEqual(response.body, {code: MURYA_ERROR.FORBIDDEN});
    } finally {
        restoreAll(restores);
    }
});

test("POST /api/rewards/:id/purchase executes the full authenticated flow and records an audit log", async () => {
    const auditCalls: AuditCall[] = [];
    const restores = [
        ...createAuthPatches(),
        patch(auditLogService, "createAuditLog", async (data: AuditCall) => {
            auditCalls.push(data);
            return true;
        }),
        patch(db.prisma, "$transaction", async (callback: (tx: ReturnType<typeof createPurchaseTx>) => Promise<unknown>) => {
            return callback(createPurchaseTx());
        }),
        patch(currencyLedger, "getDiamondsBalance", async () => 100),
        patch(currencyLedger, "applyDiamondsLedgerDelta", async () => 40),
        patch(rewardsUtils, "generateVoucherCode", () => "MURYA-FIXED"),
        patch(translate, "getTranslationsMap", async () => new Map([["reward-1::title", "Titre recompense"]])),
    ];

    try {
        const response = await requestJson("/api/rewards/reward-1/purchase", {
            method: "POST",
            headers: {
                Authorization: "Bearer signed-token",
                "Content-Type": "application/json",
                "Idempotency-Key": "idem-1",
                "Accept-Language": "fr-FR",
            },
            body: JSON.stringify({quantity: 2}),
        });

        assert.equal(response.status, 201);
        assert.deepEqual(response.body, {
            purchase: {
                id: "purchase-1",
                status: RewardPurchaseStatus.READY,
                totalCostDiamonds: 60,
                voucherCode: "MURYA-FIXED",
                voucherLink: null,
                reward: {
                    id: "reward-1",
                    title: "Titre recompense",
                },
            },
            wallet: {diamonds: 40},
        });

        await new Promise((resolve) => setImmediate(resolve));

        assert.equal(auditCalls.length, 1);
        assert.equal(auditCalls[0].actorUserId, "user-1");
        assert.equal(auditCalls[0].actorRoleId, "role-1");
        assert.equal(auditCalls[0].isAdmin, false);
        assert.equal(auditCalls[0].method, "POST");
        assert.equal(auditCalls[0].path, "/api/rewards/reward-1/purchase");
        assert.equal(auditCalls[0].route, "/api/rewards/:id/purchase");
        assert.equal(auditCalls[0].statusCode, 201);
    } finally {
        restoreAll(restores);
    }
});

test("POST /api/rewards/:id/purchase returns 200 for idempotent responses", async () => {
    const restores = [
        ...createAuthPatches(),
        patch(auditLogService, "createAuditLog", async () => true),
        patch(rewardsService, "purchaseReward", async () => ({
            purchase: {
                id: "purchase-1",
                status: RewardPurchaseStatus.READY,
                totalCostDiamonds: 30,
                voucherCode: "MURYA-FIXED",
                voucherLink: null,
                reward: {
                    id: "reward-1",
                    title: "Titre recompense",
                },
            },
            wallet: {diamonds: 70},
            idempotent: true,
        })),
    ];

    try {
        const response = await requestJson("/api/rewards/reward-1/purchase", {
            method: "POST",
            headers: {
                Authorization: "Bearer signed-token",
                "Content-Type": "application/json",
                "Idempotency-Key": "idem-2",
            },
            body: JSON.stringify({quantity: 1}),
        });

        assert.equal(response.status, 200);
        assert.deepEqual(response.body, {
            purchase: {
                id: "purchase-1",
                status: RewardPurchaseStatus.READY,
                totalCostDiamonds: 30,
                voucherCode: "MURYA-FIXED",
                voucherLink: null,
                reward: {
                    id: "reward-1",
                    title: "Titre recompense",
                },
            },
            wallet: {diamonds: 70},
        });
    } finally {
        restoreAll(restores);
    }
});

test("POST /api/resources/generate returns 202 with the on-demand generation receipt", async () => {
    let receivedArgs: unknown[] | null = null;
    const restores = [
        ...createAuthPatches(),
        patch(auditLogService, "createAuditLog", async () => true),
        patch(resourceGenerationService, "requestResourceGeneration", async (...args: unknown[]) => {
            receivedArgs = args;
            return {
                requestId: "request-1",
                status: "QUEUED",
                type: "podcast",
                topic: "Forecasting",
                level: "advanced",
                userJobId: "user-job-1",
                costDiamonds: 2000,
                wallet: {diamonds: 6400},
            };
        }),
    ];

    try {
        const response = await requestJson("/api/resources/generate", {
            method: "POST",
            headers: {
                Authorization: "Bearer signed-token",
                "Content-Type": "application/json",
                "Idempotency-Key": "idem-resource-1",
                "Accept-Language": "fr-FR",
            },
            body: JSON.stringify({
                type: "podcast",
                topic: "Forecasting",
                level: "advanced",
            }),
        });

        assert.equal(response.status, 202);
        assert.deepEqual(response.body, {
            requestId: "request-1",
            status: "QUEUED",
            type: "podcast",
            topic: "Forecasting",
            level: "advanced",
            userJobId: "user-job-1",
            costDiamonds: 2000,
            wallet: {diamonds: 6400},
        });
        assert.deepEqual(receivedArgs, [
            "user-1",
            {type: "podcast", topic: "Forecasting", level: "advanced"},
            "idem-resource-1",
            "fr",
        ]);
    } finally {
        restoreAll(restores);
    }
});

test("POST /api/resources/generate returns 503 when the request already failed synchronously", async () => {
    const restores = [
        ...createAuthPatches(),
        patch(auditLogService, "createAuditLog", async () => true),
        patch(resourceGenerationService, "requestResourceGeneration", async () => ({
            requestId: "request-failed-1",
            status: "FAILED",
            type: "article",
            topic: "Forecasting",
            level: "advanced",
            userJobId: "user-job-1",
            costDiamonds: 1000,
            wallet: {diamonds: 8400},
        })),
    ];

    try {
        const response = await requestJson("/api/resources/generate", {
            method: "POST",
            headers: {
                Authorization: "Bearer signed-token",
                "Content-Type": "application/json",
                "Idempotency-Key": "idem-resource-failed",
            },
            body: JSON.stringify({
                type: "article",
                topic: "Forecasting",
                level: "advanced",
            }),
        });

        assert.equal(response.status, 503);
        assert.deepEqual(response.body, {
            requestId: "request-failed-1",
            status: "FAILED",
            type: "article",
            topic: "Forecasting",
            level: "advanced",
            userJobId: "user-job-1",
            costDiamonds: 1000,
            wallet: {diamonds: 8400},
        });
    } finally {
        restoreAll(restores);
    }
});

test("GET /api/resources/generations/:requestId returns the tracked generation state", async () => {
    const restores = [
        ...createAuthPatches(),
        patch(auditLogService, "createAuditLog", async () => true),
        patch(resourceGenerationService, "getResourceGenerationStatus", async () => ({
            id: "request-2",
            status: "FAILED",
            type: "video",
            topic: "Negotiation",
            level: "intermediate",
            errorCode: "FFMPEG_UNAVAILABLE",
            errorMessage: "ffmpeg is missing on the worker runtime.",
            refunded: true,
            wallet: {diamonds: 8000},
        })),
    ];

    try {
        const response = await requestJson("/api/resources/generations/request-2", {
            headers: {
                Authorization: "Bearer signed-token",
            },
        });

        assert.equal(response.status, 200);
        assert.deepEqual(response.body, {
            id: "request-2",
            status: "FAILED",
            type: "video",
            topic: "Negotiation",
            level: "intermediate",
            errorCode: "FFMPEG_UNAVAILABLE",
            errorMessage: "ffmpeg is missing on the worker runtime.",
            refunded: true,
            wallet: {diamonds: 8000},
        });
    } finally {
        restoreAll(restores);
    }
});

test("GET /api/search rejects invalid section names before calling the service", async () => {
    let called = false;
    const restores = [
        ...createAuthPatches(),
        patch(searchService, "globalSearch", async () => {
            called = true;
            return {
                query: "ignored",
                took_ms: 0,
                sections: {
                    jobs: {items: [], next_cursor: null, total: null},
                    jobFamilies: {items: [], next_cursor: null, total: null},
                    learningResources: {items: [], next_cursor: null, total: null},
                    users: {items: [], next_cursor: null, total: null},
                },
                errors: {
                    jobs: null,
                    jobFamilies: null,
                    learningResources: null,
                    users: null,
                },
            };
        }),
    ];

    try {
        const response = await requestJson("/api/search?q=backend&sections=unknown", {
            headers: {
                Authorization: "Bearer signed-token",
            },
        });

        assert.equal(response.status, 400);
        assert.deepEqual(response.body, {code: MURYA_ERROR.INVALID_REQUEST});
        assert.equal(called, false);
    } finally {
        restoreAll(restores);
    }
});

test("GET /api/search returns aggregated results for authenticated users", async () => {
    const restores = [
        ...createAuthPatches(),
        patch(searchService, "globalSearch", async (options: any) => ({
            query: options.query,
            took_ms: 12,
            sections: {
                jobs: {
                    items: [{
                        type: "job",
                        id: "job-1",
                        title: "Backend Engineer",
                        subtitle: "Engineering",
                        image_url: null,
                        createdAt: new Date("2026-03-16T00:00:00.000Z"),
                    }],
                    next_cursor: null,
                    total: 1,
                },
                jobFamilies: {items: [], next_cursor: null, total: 0},
                learningResources: {items: [], next_cursor: null, total: 0},
                users: {items: [], next_cursor: null, total: 0},
            },
            errors: {
                jobs: null,
                jobFamilies: null,
                learningResources: null,
                users: null,
            },
        })),
    ];

    try {
        const response = await requestJson("/api/search?q=backend&sections=jobs&includeTotal=true&limit=3", {
            headers: {
                Authorization: "Bearer signed-token",
                "Accept-Language": "fr-FR",
            },
        });

        assert.equal(response.status, 200);
        assert.equal(response.body.query, "backend");
        assert.equal(response.body.sections.jobs.total, 1);
        assert.equal(response.body.sections.jobs.items[0].title, "Backend Engineer");
        assert.deepEqual(response.body.errors, {
            jobs: null,
            jobFamilies: null,
            learningResources: null,
            users: null,
        });
    } finally {
        restoreAll(restores);
    }
});

test("POST /api/files rejects unsupported MIME types", async () => {
    const restores = [
        ...createAuthPatches(),
        patch(auditLogService, "createAuditLog", async () => true),
    ];

    try {
        const form = new FormData();
        form.set("file", new Blob(["plain text"], {type: "text/plain"}), "notes.txt");

        const response = await fetch(`${harness.baseUrl}/api/files`, {
            method: "POST",
            headers: {
                Authorization: "Bearer signed-token",
            },
            body: form,
        });

        assert.equal(response.status, 400);
        assert.deepEqual(await response.json(), {code: MURYA_ERROR.INVALID_REQUEST});
    } finally {
        restoreAll(restores);
    }
});

test("POST /api/files stores a disk-backed upload with a stable file_url", async () => {
    const restores = [
        ...createAuthPatches(),
        patch(auditLogService, "createAuditLog", async () => true),
        patch(db.prisma.uploadedFile, "create", async ({data}: any) => ({
            id: "upload-1",
            ...data,
        })),
    ];

    let uploadedPath: string | null = null;

    try {
        const form = new FormData();
        form.set("file", new Blob(["binary payload"], {type: "application/pdf"}), "report.pdf");

        const response = await fetch(`${harness.baseUrl}/api/files`, {
            method: "POST",
            headers: {
                Authorization: "Bearer signed-token",
            },
            body: form,
        });
        const body = await response.json();

        assert.equal(response.status, 201);
        assert.equal(body.data.id, "upload-1");
        assert.equal(body.data.file_name, "report.pdf");
        assert.match(body.data.file_url, /^\/uploads\/\d+-report\.pdf$/);

        uploadedPath = uploadService.resolveUploadDiskPath(body.data.file_url);
        const contents = await fs.readFile(uploadedPath, "utf8");
        assert.equal(contents, "binary payload");
    } finally {
        if (uploadedPath) {
            await fs.rm(uploadedPath, {force: true});
        }
        restoreAll(restores);
    }
});

test("DELETE /api/files/:id removes the local file after deleting the upload record", async () => {
    const uniqueDir = `http-upload-${Date.now()}`;
    const diskDir = path.join(process.cwd(), "uploads", uniqueDir);
    const filePath = path.join(diskDir, "remove-me.pdf");
    const fileUrl = `/uploads/${uniqueDir}/remove-me.pdf`;
    const restores = [
        ...createAuthPatches(),
        patch(auditLogService, "createAuditLog", async () => true),
        patch(db.prisma.uploadedFile, "delete", async () => ({
            id: "upload-1",
            file_url: fileUrl,
        })),
    ];

    await fs.mkdir(diskDir, {recursive: true});
    await fs.writeFile(filePath, "cleanup");

    try {
        const response = await requestJson("/api/files/upload-1", {
            method: "DELETE",
            headers: {
                Authorization: "Bearer signed-token",
            },
        });

        assert.equal(response.status, 200);
        assert.equal(response.body.data.id, "upload-1");
        await assert.rejects(() => fs.access(filePath));
    } finally {
        await fs.rm(path.join(process.cwd(), "uploads", uniqueDir), {recursive: true, force: true});
        restoreAll(restores);
    }
});

test("POST /api/admin/rewards requires admin privileges", async () => {
    const restores = createAuthPatches({isAdmin: false});

    try {
        const response = await requestJson("/api/admin/rewards", {
            method: "POST",
            headers: {
                Authorization: "Bearer signed-token",
                "Content-Type": "application/json",
            },
            body: JSON.stringify({code: "reward-1", title: "Reward title"}),
        });

        assert.equal(response.status, 403);
        assert.deepEqual(response.body, {code: MURYA_ERROR.FORBIDDEN});
    } finally {
        restoreAll(restores);
    }
});

test("POST /api/admin/rewards creates rewards for admin users", async () => {
    const auditCalls: AuditCall[] = [];
    const restores = [
        ...createAuthPatches({isAdmin: true}),
        patch(auditLogService, "createAuditLog", async (data: AuditCall) => {
            auditCalls.push(data);
            return true;
        }),
        patch(rewardsService, "createReward", async () => ({
            id: "reward-1",
            code: "reward-1",
            title: "Reward title",
            fulfillmentMode: RewardFulfillmentMode.LOCAL,
        })),
    ];

    try {
        const response = await requestJson("/api/admin/rewards", {
            method: "POST",
            headers: {
                Authorization: "Bearer signed-token",
                "Content-Type": "application/json",
                "Accept-Language": "fr-FR",
            },
            body: JSON.stringify({
                code: "reward-1",
                title: "Reward title",
            }),
        });

        assert.equal(response.status, 201);
        assert.deepEqual(response.body, {
            data: {
                id: "reward-1",
                code: "reward-1",
                title: "Reward title",
                fulfillmentMode: RewardFulfillmentMode.LOCAL,
            },
        });

        await new Promise((resolve) => setImmediate(resolve));

        assert.equal(auditCalls.length, 1);
        assert.equal(auditCalls[0].path, "/api/admin/rewards");
        assert.equal(auditCalls[0].route, "/api/admin/rewards");
        assert.equal(auditCalls[0].statusCode, 201);
    } finally {
        restoreAll(restores);
    }
});

test("PATCH /api/admin/rewards/:id updates a reward", async () => {
    const restores = [
        ...createAuthPatches({isAdmin: true}),
        patch(auditLogService, "createAuditLog", async () => true),
        patch(rewardsService, "updateReward", async () => ({
            id: "reward-1",
            title: "Updated reward",
        })),
    ];

    try {
        const response = await requestJson("/api/admin/rewards/reward-1", {
            method: "PATCH",
            headers: {
                Authorization: "Bearer signed-token",
                "Content-Type": "application/json",
            },
            body: JSON.stringify({title: "Updated reward"}),
        });

        assert.equal(response.status, 200);
        assert.deepEqual(response.body, {
            data: {
                id: "reward-1",
                title: "Updated reward",
            },
        });
    } finally {
        restoreAll(restores);
    }
});

test("POST /api/admin/rewards/:id/stock validates delta before calling the service", async () => {
    let called = false;
    const restores = [
        ...createAuthPatches({isAdmin: true}),
        patch(rewardsService, "adjustRewardStock", async () => {
            called = true;
            return {id: "reward-1"};
        }),
    ];

    try {
        const response = await requestJson("/api/admin/rewards/reward-1/stock", {
            method: "POST",
            headers: {
                Authorization: "Bearer signed-token",
                "Content-Type": "application/json",
            },
            body: JSON.stringify({delta: 1.5}),
        });

        assert.equal(response.status, 400);
        assert.deepEqual(response.body, {code: MURYA_ERROR.INVALID_REQUEST});
        assert.equal(called, false);
    } finally {
        restoreAll(restores);
    }
});

test("POST /api/admin/rewards/:id/stock adjusts the remaining stock", async () => {
    const restores = [
        ...createAuthPatches({isAdmin: true}),
        patch(auditLogService, "createAuditLog", async () => true),
        patch(rewardsService, "adjustRewardStock", async () => ({
            id: "reward-1",
            remainingStock: 9,
        })),
    ];

    try {
        const response = await requestJson("/api/admin/rewards/reward-1/stock", {
            method: "POST",
            headers: {
                Authorization: "Bearer signed-token",
                "Content-Type": "application/json",
            },
            body: JSON.stringify({delta: 4}),
        });

        assert.equal(response.status, 200);
        assert.deepEqual(response.body, {
            data: {
                id: "reward-1",
                remainingStock: 9,
            },
        });
    } finally {
        restoreAll(restores);
    }
});

test("PATCH /api/admin/reward-purchases/:id/mark-ready marks external purchases as ready", async () => {
    const restores = [
        ...createAuthPatches({isAdmin: true}),
        patch(auditLogService, "createAuditLog", async () => true),
        patch(rewardsService, "markPurchaseReady", async () => ({
            purchase: {
                id: "purchase-1",
                status: RewardPurchaseStatus.READY,
                voucherCode: "READY-123",
                voucherLink: "https://example.test/voucher",
                reward: {
                    id: "reward-1",
                    title: "Reward title",
                },
            },
        })),
    ];

    try {
        const response = await requestJson("/api/admin/reward-purchases/purchase-1/mark-ready", {
            method: "PATCH",
            headers: {
                Authorization: "Bearer signed-token",
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                voucherCode: "READY-123",
                voucherLink: "https://example.test/voucher",
            }),
        });

        assert.equal(response.status, 200);
        assert.equal(response.body.data.purchase.status, RewardPurchaseStatus.READY);
        assert.equal(response.body.data.purchase.voucherCode, "READY-123");
    } finally {
        restoreAll(restores);
    }
});

test("POST /api/admin/reward-purchases/:id/refund refunds the purchase and credits the wallet", async () => {
    const restores = [
        ...createAuthPatches({isAdmin: true}),
        patch(auditLogService, "createAuditLog", async () => true),
        patch(rewardsService, "refundPurchase", async () => ({
            purchase: {
                id: "purchase-1",
                status: RewardPurchaseStatus.REFUNDED,
            },
            wallet: {diamonds: 120},
        })),
    ];

    try {
        const response = await requestJson("/api/admin/reward-purchases/purchase-1/refund", {
            method: "POST",
            headers: {
                Authorization: "Bearer signed-token",
                "Content-Type": "application/json",
            },
            body: JSON.stringify({}),
        });

        assert.equal(response.status, 200);
        assert.deepEqual(response.body, {
            purchase: {
                id: "purchase-1",
                status: RewardPurchaseStatus.REFUNDED,
            },
            wallet: {diamonds: 120},
        });
    } finally {
        restoreAll(restores);
    }
});
