import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import type { NextFunction, Request, Response } from 'express';
import {
  CompetencyRating,
  CurrencyType,
  JobProgressionLevel,
  LeagueTier,
  permissions_action,
  permissions_entity,
  RewardFulfillmentMode,
  RewardPurchaseStatus,
} from '@prisma/client';
import { MURYA_ERROR } from '../src/constants/errorCodes';

process.env.NODE_ENV ??= 'test';

const serviceErrorUtils =
  require('../src/utils/serviceError') as typeof import('../src/utils/serviceError');
const commonUtils =
  require('../src/utils/common') as typeof import('../src/utils/common');
const modulesControllers =
  require('../src/controllers/modules.controllers') as typeof import('../src/controllers/modules.controllers');
const rewardsService =
  require('../src/services/rewards.services') as typeof import('../src/services/rewards.services');
const resourceGenerationService =
  require('../src/services/resource_generation.service') as typeof import('../src/services/resource_generation.service');
const userJobsService =
  require('../src/services/user_jobs.services') as typeof import('../src/services/user_jobs.services');
const jobsService =
  require('../src/services/jobs.services') as typeof import('../src/services/jobs.services');
const articleService =
  require('../src/services/generateMarkdownArticleForLastQuiz') as typeof import('../src/services/generateMarkdownArticleForLastQuiz');
const onDemandGenerationService =
  require('../src/services/on_demand_generation.service') as typeof import('../src/services/on_demand_generation.service');
const moduleService =
  require('../src/services/modules.services') as typeof import('../src/services/modules.services');
const searchService =
  require('../src/services/search.services') as typeof import('../src/services/search.services');
const uploadService =
  require('../src/services/upload.services') as typeof import('../src/services/upload.services');
const litellmAdapter =
  require('../src/mci/llm/litellm-adapter') as typeof import('../src/mci/llm/litellm-adapter');
const mediaRenderService =
  require('../src/services/media_render.service') as typeof import('../src/services/media_render.service');
const objectStorageService =
  require('../src/services/object_storage.service') as typeof import('../src/services/object_storage.service');
const elevenlabsService =
  require('../src/services/elevenlabs.service') as typeof import('../src/services/elevenlabs.service');
const learningResourceAccess =
  require('../src/services/learning_resources.access') as typeof import('../src/services/learning_resources.access');
const i18n =
  require('../src/middlewares/i18n') as typeof import('../src/middlewares/i18n');
const auditLogMiddleware =
  require('../src/middlewares/auditLog') as typeof import('../src/middlewares/auditLog');
const auditLogService =
  require('../src/services/audit_logs.services') as typeof import('../src/services/audit_logs.services');
const db = require('../src/config/db') as typeof import('../src/config/db');
const redisConfig =
  require('../src/config/redis') as typeof import('../src/config/redis');
const articleHandler =
  require('../src/mci/workers/article.handler') as typeof import('../src/mci/workers/article.handler');
const currencyLedger =
  require('../src/utils/currencyLedger') as typeof import('../src/utils/currencyLedger');
const rewardsUtils =
  require('../src/utils/rewards') as typeof import('../src/utils/rewards');
const translate =
  require('../src/i18n/translate') as typeof import('../src/i18n/translate');
const jwt = require('jsonwebtoken') as typeof import('jsonwebtoken');
const fsPromises =
  require('node:fs/promises') as typeof import('node:fs/promises');

type RestoreFn = () => void;

type Actor = {
  userId: string;
  userRole: string;
  isAdmin: boolean;
  preferredLangCode?: string | null;
  companyIds: string[];
  permissions: Array<{
    entity: permissions_entity;
    action: permissions_action;
  }>;
};

type MockRequest = Request & {
  user?: Actor;
  headers: Record<string, string | string[] | undefined>;
  params: Record<string, unknown>;
  query: Record<string, unknown>;
  body: Record<string, unknown>;
};

type CapturedResponse = {
  statusCode?: number;
  body?: unknown;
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

const assertClose = (actual: number, expected: number, epsilon = 1e-9) => {
  assert.ok(
    Math.abs(actual - expected) <= epsilon,
    `expected ${actual} to be within ${epsilon} of ${expected}`,
  );
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const createActor = (overrides: Partial<Actor> = {}): Actor => ({
  userId: 'user-1',
  userRole: 'role-1',
  isAdmin: false,
  preferredLangCode: 'fr',
  companyIds: ['company-1'],
  permissions: [],
  ...overrides,
});

const createReq = (overrides: Partial<MockRequest> = {}): MockRequest => {
  const req = {
    params: {},
    query: {},
    body: {},
    headers: {},
    originalUrl: '/tests',
    header(name: string) {
      const headers = this.headers as Record<
        string,
        string | string[] | undefined
      >;
      const key = Object.keys(headers).find(
        (item) => item.toLowerCase() === name.toLowerCase(),
      );
      const value = key ? headers[key] : undefined;
      return Array.isArray(value) ? value[0] : value;
    },
    ...overrides,
  };

  return req as MockRequest;
};

const createRes = (): { res: Response; captured: CapturedResponse } => {
  const captured: CapturedResponse = {};
  const res = {
    status(code: number) {
      captured.statusCode = code;
      return this;
    },
    json(body: unknown) {
      captured.body = body;
      return this;
    },
  };

  return { res: res as Response, captured };
};

const createAuditRes = (statusCode = 200) => {
  let finishHandler: (() => void) | null = null;
  const res = {
    statusCode,
    on(event: string, handler: () => void) {
      if (event === 'finish') {
        finishHandler = handler;
      }
      return this;
    },
  };

  return {
    res: res as unknown as Response,
    finish() {
      finishHandler?.();
    },
  };
};

const createNextSpy = () => {
  let called = 0;
  const next: NextFunction = () => {
    called += 1;
  };

  return {
    next,
    get called() {
      return called;
    },
  };
};

const createPurchaseTx = (
  overrides: Partial<{
    existingPurchase: any;
    reward: any;
    createdPurchase: any;
    user: any;
    stockUpdateCount: number;
  }> = {},
) => {
  const reward = overrides.reward ?? {
    id: 'reward-1',
    title: 'Reward title',
    costDiamonds: 30,
    remainingStock: 5,
    isActive: true,
    visibleFrom: null,
    visibleTo: null,
    fulfillmentMode: RewardFulfillmentMode.LOCAL,
    providerKey: null,
    externalProductId: null,
  };

  const createdPurchase = overrides.createdPurchase ?? {
    id: 'purchase-1',
    status: RewardPurchaseStatus.READY,
    totalCostDiamonds: 60,
    voucherCode: 'MURYA-FIXED',
    voucherLink: null,
    reward: {
      id: reward.id,
      title: reward.title,
      fulfillmentMode: reward.fulfillmentMode,
      providerKey: reward.providerKey,
      externalProductId: reward.externalProductId,
    },
  };

  return {
    rewardPurchase: {
      findUnique: async () => overrides.existingPurchase ?? null,
      create: async () => createdPurchase,
    },
    reward: {
      findUnique: async () => reward,
      updateMany: async () => ({ count: overrides.stockUpdateCount ?? 1 }),
    },
    user: {
      findUnique: async () => overrides.user ?? { id: 'user-1' },
    },
  };
};

test('resolveErrorCode maps statuses and preserves explicit codes', () => {
  const { resolveErrorCode } = serviceErrorUtils;

  assert.equal(
    resolveErrorCode(500, MURYA_ERROR.OUT_OF_STOCK),
    MURYA_ERROR.OUT_OF_STOCK,
  );
  assert.equal(resolveErrorCode(401), MURYA_ERROR.AUTH_REQUIRED);
  assert.equal(resolveErrorCode(403), MURYA_ERROR.FORBIDDEN);
  assert.equal(resolveErrorCode(404), MURYA_ERROR.NOT_FOUND);
  assert.equal(resolveErrorCode(409), MURYA_ERROR.CONFLICT);
  assert.equal(resolveErrorCode(503), MURYA_ERROR.INTERNAL_ERROR);
  assert.equal(resolveErrorCode(400), MURYA_ERROR.INVALID_REQUEST);
});

test('sendHandledError returns explicit service errors without logging', () => {
  const restores = [
    patch(console, 'error', () => {
      throw new Error(
        'console.error should not be called for handled 4xx errors',
      );
    }),
  ];

  try {
    const { ServiceError, sendHandledError } = serviceErrorUtils;
    const { res, captured } = createRes();

    sendHandledError(
      res,
      new ServiceError('forbidden', 403, MURYA_ERROR.FORBIDDEN),
      'modules error:',
    );

    assert.deepEqual(captured, {
      statusCode: 403,
      body: { code: MURYA_ERROR.FORBIDDEN },
    });
  } finally {
    restoreAll(restores);
  }
});

test('sendHandledError logs unexpected 5xx errors and maps them to INTERNAL_ERROR', () => {
  const logs: unknown[][] = [];
  const restores = [
    patch(console, 'error', (...args: unknown[]) => {
      logs.push(args);
    }),
  ];

  try {
    const { sendHandledError } = serviceErrorUtils;
    const { res, captured } = createRes();

    sendHandledError(res, { statusCode: 503 }, 'purchaseReward error:');

    assert.deepEqual(captured, {
      statusCode: 503,
      body: { code: MURYA_ERROR.INTERNAL_ERROR },
    });
    assert.equal(logs.length, 1);
    assert.equal(logs[0][0], 'purchaseReward error:');
  } finally {
    restoreAll(restores);
  }
});

test('assertSelfOrAdmin allows self and admins, and rejects other actors', () => {
  const { ServiceError, assertSelfOrAdmin } = {
    ServiceError: serviceErrorUtils.ServiceError,
    assertSelfOrAdmin: commonUtils.assertSelfOrAdmin,
  };

  assert.equal(
    assertSelfOrAdmin(createReq({ user: createActor() }) as Request, 'user-1'),
    'user-1',
  );
  assert.equal(
    assertSelfOrAdmin(
      createReq({ user: createActor({ isAdmin: true }) }) as Request,
      'other-user',
    ),
    'other-user',
  );

  assert.throws(
    () => assertSelfOrAdmin(createReq() as Request, 'user-1'),
    (err: unknown) =>
      err instanceof ServiceError &&
      err.status === 401 &&
      err.code === MURYA_ERROR.AUTH_REQUIRED,
  );

  assert.throws(
    () =>
      assertSelfOrAdmin(
        createReq({ user: createActor() }) as Request,
        'other-user',
      ),
    (err: unknown) =>
      err instanceof ServiceError &&
      err.status === 403 &&
      err.code === MURYA_ERROR.FORBIDDEN,
  );
});

test('authenticateToken hydrates req.user from the database record', async () => {
  const nextSpy = createNextSpy();
  const { res, captured } = createRes();
  const req = createReq({
    headers: { Authorization: 'Bearer signed-token' },
  });
  const restores = [
    patch(jwt, 'verify', () => ({ userId: 'user-1', userRole: 'role-1' })),
    patch(db.prisma.user, 'findUnique', async () => ({
      id: 'user-1',
      roleId: 'role-1',
      isAdmin: false,
      isActive: true,
      preferredLangCode: 'fr',
      companies: [{ companyId: 'company-1' }],
      role: {
        id: 'role-1',
        permissions: [
          { entity: permissions_entity.USER, action: permissions_action.READ },
          {
            entity: permissions_entity.USER,
            action: permissions_action.UPDATE,
          },
        ],
      },
    })),
  ];

  try {
    await commonUtils.authenticateToken(req, res, nextSpy.next);

    assert.equal(nextSpy.called, 1);
    assert.equal(captured.statusCode, undefined);
    assert.deepEqual(req.user, {
      authMode: 'device_only',
      deviceId: undefined,
      email: undefined,
      phone: undefined,
      isTempAccount: false,
      userId: 'user-1',
      userRole: 'role-1',
      isAdmin: false,
      preferredLangCode: 'fr',
      companyIds: ['company-1'],
      permissions: [
        { entity: permissions_entity.USER, action: permissions_action.READ },
        { entity: permissions_entity.USER, action: permissions_action.UPDATE },
      ],
    });
  } finally {
    restoreAll(restores);
  }
});

test('authenticateToken refuses inactive users', async () => {
  const nextSpy = createNextSpy();
  const { res, captured } = createRes();
  const req = createReq({
    headers: { Authorization: 'Bearer signed-token' },
  });
  const restores = [
    patch(jwt, 'verify', () => ({ userId: 'user-1', userRole: 'role-1' })),
    patch(db.prisma.user, 'findUnique', async () => ({
      id: 'user-1',
      roleId: 'role-1',
      isAdmin: false,
      isActive: false,
      preferredLangCode: 'fr',
      companies: [],
      role: {
        id: 'role-1',
        permissions: [],
      },
    })),
  ];

  try {
    await commonUtils.authenticateToken(req, res, nextSpy.next);

    assert.equal(nextSpy.called, 0);
    assert.deepEqual(captured, {
      statusCode: 403,
      body: { code: MURYA_ERROR.FORBIDDEN },
    });
  } finally {
    restoreAll(restores);
  }
});

test('checkPermissions uses req.user permissions and returns FORBIDDEN when a permission is missing', async () => {
  const middleware = commonUtils.checkPermissions([
    {
      entities: [permissions_entity.USER],
      actions: [permissions_action.READ, permissions_action.UPDATE],
    },
  ]);
  const nextSpy = createNextSpy();
  const { res, captured } = createRes();
  const req = createReq({
    originalUrl: '/users/1',
    user: createActor({
      permissions: [
        { entity: permissions_entity.USER, action: permissions_action.READ },
      ],
    }),
  });
  const logs: unknown[][] = [];
  const restores = [
    patch(console, 'log', (...args: unknown[]) => {
      logs.push(args);
    }),
  ];

  try {
    await middleware(req, res, nextSpy.next);

    assert.equal(nextSpy.called, 0);
    assert.deepEqual(captured, {
      statusCode: 403,
      body: { code: MURYA_ERROR.FORBIDDEN },
    });
    assert.equal(logs[0][0], 'Unauthorized access to route: ');
  } finally {
    restoreAll(restores);
  }
});

test('requireAdmin allows admins and rejects non-admin actors', async () => {
  const adminNext = createNextSpy();
  const adminRes = createRes();
  await commonUtils.requireAdmin(
    createReq({ user: createActor({ isAdmin: true }) }),
    adminRes.res,
    adminNext.next,
  );
  assert.equal(adminNext.called, 1);

  const nonAdminNext = createNextSpy();
  const nonAdminRes = createRes();
  await commonUtils.requireAdmin(
    createReq({ user: createActor({ isAdmin: false }) }),
    nonAdminRes.res,
    nonAdminNext.next,
  );
  assert.equal(nonAdminNext.called, 0);
  assert.deepEqual(nonAdminRes.captured, {
    statusCode: 403,
    body: { code: MURYA_ERROR.FORBIDDEN },
  });
});

test('detectLanguage prefers the request header, then the user preference, then fr', async () => {
  assert.equal(
    await i18n.detectLanguage(
      createReq({
        headers: { 'accept-language': 'en-US,en;q=0.9' },
        user: createActor({ preferredLangCode: 'fr' }),
      }),
    ),
    'en',
  );

  assert.equal(
    await i18n.detectLanguage(
      createReq({
        user: createActor({ preferredLangCode: 'es' }),
      }),
    ),
    'es',
  );

  assert.equal(await i18n.detectLanguage(createReq()), 'fr');
});

test('listModules rejects invalid limit values before calling collaborators', async () => {
  for (const limit of ['0', 'abc', '-2']) {
    let detectLanguageCalled = false;
    let listModulesCalled = false;
    const { res, captured } = createRes();
    const restores = [
      patch(i18n, 'detectLanguage', async () => {
        detectLanguageCalled = true;
        return 'fr';
      }),
      patch(moduleService, 'listModules', async () => {
        listModulesCalled = true;
        return { items: [] };
      }),
    ];

    try {
      await modulesControllers.listModules(
        createReq({ query: { limit } }),
        res,
        (() => undefined) as NextFunction,
      );

      assert.deepEqual(captured, {
        statusCode: 400,
        body: { code: MURYA_ERROR.INVALID_REQUEST },
      });
      assert.equal(detectLanguageCalled, false);
      assert.equal(listModulesCalled, false);
    } finally {
      restoreAll(restores);
    }
  }
});

test('listUserModules allows self-access and returns service data', async () => {
  const calls: string[] = [];
  const { res, captured } = createRes();
  const restores = [
    patch(moduleService, 'ensureUserExists', async (userId: string) => {
      calls.push(`ensure:${userId}`);
    }),
    patch(moduleService, 'listUserModules', async (userId: string) => {
      calls.push(`list:${userId}`);
      return [{ id: 'module-1' }];
    }),
  ];

  try {
    await modulesControllers.listUserModules(
      createReq({
        params: { userId: 'user-1' },
        user: createActor(),
      }),
      res,
      (() => undefined) as NextFunction,
    );

    assert.deepEqual(captured, {
      statusCode: 200,
      body: { data: [{ id: 'module-1' }] },
    });
    assert.deepEqual(calls, ['ensure:user-1', 'list:user-1']);
  } finally {
    restoreAll(restores);
  }
});

test('listUserModules rejects cross-user access before calling the service layer', async () => {
  let serviceCalled = false;
  const { res, captured } = createRes();
  const restores = [
    patch(moduleService, 'ensureUserExists', async () => {
      serviceCalled = true;
    }),
  ];

  try {
    await modulesControllers.listUserModules(
      createReq({
        params: { userId: 'other-user' },
        user: createActor({ userId: 'user-1', isAdmin: false }),
      }),
      res,
      (() => undefined) as NextFunction,
    );

    assert.equal(serviceCalled, false);
    assert.deepEqual(captured, {
      statusCode: 403,
      body: { code: MURYA_ERROR.FORBIDDEN },
    });
  } finally {
    restoreAll(restores);
  }
});

test('listUserModules preserves explicit service error codes', async () => {
  const { res, captured } = createRes();
  const restores = [
    patch(moduleService, 'ensureUserExists', async () => {
      throw new serviceErrorUtils.ServiceError(
        'user missing',
        404,
        MURYA_ERROR.USER_NOT_FOUND,
      );
    }),
  ];

  try {
    await modulesControllers.listUserModules(
      createReq({
        params: { userId: 'user-1' },
        user: createActor(),
      }),
      res,
      (() => undefined) as NextFunction,
    );

    assert.deepEqual(captured, {
      statusCode: 404,
      body: { code: MURYA_ERROR.USER_NOT_FOUND },
    });
  } finally {
    restoreAll(restores);
  }
});

test('reorderUserLandingModules rejects duplicate module ids before service execution', async () => {
  let serviceCalled = false;
  const { res, captured } = createRes();
  const restores = [
    patch(moduleService, 'ensureUserExists', async () => {
      serviceCalled = true;
    }),
    patch(moduleService, 'reorderUserLandingModules', async () => {
      serviceCalled = true;
      return { items: [] };
    }),
  ];

  try {
    await modulesControllers.reorderUserLandingModules(
      createReq({
        params: { userId: 'user-1' },
        user: createActor(),
        body: {
          orders: [
            { moduleId: 'module-1', order: 1 },
            { moduleId: 'module-1', order: 2 },
          ],
        },
      }),
      res,
      (() => undefined) as NextFunction,
    );

    assert.equal(serviceCalled, false);
    assert.deepEqual(captured, {
      statusCode: 400,
      body: { code: MURYA_ERROR.INVALID_REQUEST },
    });
  } finally {
    restoreAll(restores);
  }
});

test('listUserLandingModulesAudit rejects invalid dates', async () => {
  let serviceCalled = false;
  const { res, captured } = createRes();
  const restores = [
    patch(moduleService, 'ensureUserExists', async () => {
      serviceCalled = true;
    }),
    patch(moduleService, 'listUserLandingModuleEvents', async () => {
      serviceCalled = true;
      return [];
    }),
  ];

  try {
    await modulesControllers.listUserLandingModulesAudit(
      createReq({
        params: { userId: 'user-1' },
        query: { since: 'not-a-date' },
        user: createActor(),
      }),
      res,
      (() => undefined) as NextFunction,
    );

    assert.equal(serviceCalled, false);
    assert.deepEqual(captured, {
      statusCode: 400,
      body: { code: MURYA_ERROR.INVALID_REQUEST },
    });
  } finally {
    restoreAll(restores);
  }
});

test('purchaseReward retries a serializable transaction conflict and then succeeds', async () => {
  let attempts = 0;
  const restores = [
    patch(
      db.prisma,
      '$transaction',
      async (
        callback: (tx: ReturnType<typeof createPurchaseTx>) => Promise<unknown>,
      ) => {
        attempts += 1;
        if (attempts === 1) {
          throw { code: 'P2034' };
        }
        return callback(createPurchaseTx());
      },
    ),
    patch(currencyLedger, 'getDiamondsBalance', async () => 100),
    patch(currencyLedger, 'applyDiamondsLedgerDelta', async () => 40),
    patch(rewardsUtils, 'generateVoucherCode', () => 'MURYA-FIXED'),
    patch(
      translate,
      'getTranslationsMap',
      async () => new Map([['reward-1::title', 'Titre recompense']]),
    ),
  ];

  try {
    const result = await rewardsService.purchaseReward(
      'user-1',
      'reward-1',
      2,
      'idempotency-key',
      'fr',
    );

    assert.equal(attempts, 2);
    assert.deepEqual(result, {
      purchase: {
        id: 'purchase-1',
        status: RewardPurchaseStatus.READY,
        totalCostDiamonds: 60,
        voucherCode: 'MURYA-FIXED',
        voucherLink: null,
        reward: { id: 'reward-1', title: 'Titre recompense' },
      },
      wallet: { diamonds: 40 },
      idempotent: false,
    });
  } finally {
    restoreAll(restores);
  }
});

test('purchaseReward turns repeated serializable conflicts into a 409 service error', async () => {
  const restores = [
    patch(db.prisma, '$transaction', async () => {
      throw { code: 'P2034' };
    }),
  ];

  try {
    await assert.rejects(
      () =>
        rewardsService.purchaseReward(
          'user-1',
          'reward-1',
          1,
          'idempotency-key',
          'fr',
        ),
      (err: unknown) =>
        err instanceof serviceErrorUtils.ServiceError &&
        err.status === 409 &&
        err.code === MURYA_ERROR.CONFLICT,
    );
  } finally {
    restoreAll(restores);
  }
});

test('purchaseReward resolves unique-key races through the idempotency fallback', async () => {
  const restores = [
    patch(db.prisma, '$transaction', async () => {
      throw { code: 'P2002' };
    }),
    patch(db.prisma.rewardPurchase, 'findUnique', async () => ({
      id: 'purchase-1',
      status: RewardPurchaseStatus.READY,
      totalCostDiamonds: 30,
      voucherCode: 'MURYA-FIXED',
      voucherLink: null,
      reward: {
        id: 'reward-1',
        title: 'Reward title',
      },
    })),
    patch(currencyLedger, 'getDiamondsBalance', async () => 70),
    patch(
      translate,
      'getTranslationsMap',
      async () => new Map([['reward-1::title', 'Titre recompense']]),
    ),
  ];

  try {
    const result = await rewardsService.purchaseReward(
      'user-1',
      'reward-1',
      1,
      'idempotency-key',
      'fr',
    );

    assert.deepEqual(result, {
      purchase: {
        id: 'purchase-1',
        status: RewardPurchaseStatus.READY,
        totalCostDiamonds: 30,
        voucherCode: 'MURYA-FIXED',
        voucherLink: null,
        reward: { id: 'reward-1', title: 'Titre recompense' },
      },
      wallet: { diamonds: 70 },
      idempotent: true,
    });
  } finally {
    restoreAll(restores);
  }
});

test('purchaseReward requires an Idempotency-Key header', async () => {
  await assert.rejects(
    () => rewardsService.purchaseReward('user-1', 'reward-1', 1, '', 'fr'),
    (err: unknown) =>
      err instanceof serviceErrorUtils.ServiceError &&
      err.status === 400 &&
      err.code === MURYA_ERROR.IDEMPOTENCY_REQUIRED,
  );
});

test('purchaseReward rejects inactive rewards', async () => {
  const restores = [
    patch(
      db.prisma,
      '$transaction',
      async (
        callback: (tx: ReturnType<typeof createPurchaseTx>) => Promise<unknown>,
      ) => {
        return callback(
          createPurchaseTx({
            reward: {
              id: 'reward-1',
              title: 'Reward title',
              costDiamonds: 30,
              remainingStock: 5,
              isActive: false,
              visibleFrom: null,
              visibleTo: null,
              fulfillmentMode: RewardFulfillmentMode.LOCAL,
              providerKey: null,
              externalProductId: null,
            },
          }),
        );
      },
    ),
  ];

  try {
    await assert.rejects(
      () =>
        rewardsService.purchaseReward(
          'user-1',
          'reward-1',
          1,
          'idem-inactive',
          'fr',
        ),
      (err: unknown) =>
        err instanceof serviceErrorUtils.ServiceError &&
        err.status === 400 &&
        err.code === MURYA_ERROR.REWARD_NOT_ACTIVE,
    );
  } finally {
    restoreAll(restores);
  }
});

test('purchaseReward rejects purchases when the wallet balance is insufficient', async () => {
  const restores = [
    patch(
      db.prisma,
      '$transaction',
      async (
        callback: (tx: ReturnType<typeof createPurchaseTx>) => Promise<unknown>,
      ) => {
        return callback(createPurchaseTx());
      },
    ),
    patch(currencyLedger, 'getDiamondsBalance', async () => 10),
  ];

  try {
    await assert.rejects(
      () =>
        rewardsService.purchaseReward(
          'user-1',
          'reward-1',
          1,
          'idem-low-balance',
          'fr',
        ),
      (err: unknown) =>
        err instanceof serviceErrorUtils.ServiceError &&
        err.status === 409 &&
        err.code === MURYA_ERROR.NOT_ENOUGH_DIAMONDS,
    );
  } finally {
    restoreAll(restores);
  }
});

test('purchaseReward rejects purchases when the reward is out of stock', async () => {
  const restores = [
    patch(
      db.prisma,
      '$transaction',
      async (
        callback: (tx: ReturnType<typeof createPurchaseTx>) => Promise<unknown>,
      ) => {
        return callback(
          createPurchaseTx({
            reward: {
              id: 'reward-1',
              title: 'Reward title',
              costDiamonds: 30,
              remainingStock: 0,
              isActive: true,
              visibleFrom: null,
              visibleTo: null,
              fulfillmentMode: RewardFulfillmentMode.LOCAL,
              providerKey: null,
              externalProductId: null,
            },
          }),
        );
      },
    ),
    patch(currencyLedger, 'getDiamondsBalance', async () => 100),
  ];

  try {
    await assert.rejects(
      () =>
        rewardsService.purchaseReward(
          'user-1',
          'reward-1',
          1,
          'idem-out-of-stock',
          'fr',
        ),
      (err: unknown) =>
        err instanceof serviceErrorUtils.ServiceError &&
        err.status === 409 &&
        err.code === MURYA_ERROR.OUT_OF_STOCK,
    );
  } finally {
    restoreAll(restores);
  }
});

test('purchaseReward rejects external fulfillment while the queue worker is unavailable', async () => {
  const logs: unknown[][] = [];
  const restores = [
    patch(console, 'log', (...args: unknown[]) => {
      logs.push(args);
    }),
    patch(
      db.prisma,
      '$transaction',
      async (
        callback: (tx: ReturnType<typeof createPurchaseTx>) => Promise<unknown>,
      ) => {
        return callback(
          createPurchaseTx({
            reward: {
              id: 'reward-1',
              title: 'Reward title',
              costDiamonds: 30,
              remainingStock: 5,
              isActive: true,
              visibleFrom: null,
              visibleTo: null,
              fulfillmentMode: RewardFulfillmentMode.EXTERNAL,
              providerKey: 'provider-1',
              externalProductId: 'ext-1',
            },
            createdPurchase: {
              id: 'purchase-2',
              status: RewardPurchaseStatus.FULFILLING,
              totalCostDiamonds: 30,
              voucherCode: null,
              voucherLink: null,
              reward: {
                id: 'reward-1',
                title: 'Reward title',
                fulfillmentMode: RewardFulfillmentMode.EXTERNAL,
                providerKey: 'provider-1',
                externalProductId: 'ext-1',
              },
            },
          }),
        );
      },
    ),
    patch(currencyLedger, 'getDiamondsBalance', async () => 100),
    patch(currencyLedger, 'applyDiamondsLedgerDelta', async () => 70),
    patch(
      translate,
      'getTranslationsMap',
      async () => new Map<string, string>(),
    ),
  ];

  try {
    await assert.rejects(
      () =>
        rewardsService.purchaseReward(
          'user-1',
          'reward-1',
          1,
          'idem-external',
          'fr',
        ),
      (err: any) => {
        assert.equal(err?.status, 409);
        assert.equal(err?.code, 'CONFLICT');
        return true;
      },
    );
    assert.equal(logs.length, 0);
  } finally {
    restoreAll(restores);
  }
});

test('requestResourceGeneration rejects requests when the wallet balance is insufficient', async () => {
  const restores = [
    patch(
      db.prisma,
      '$transaction',
      async (callback: (tx: any) => Promise<unknown>) =>
        callback({
          resourceGenerationRequest: {
            findUnique: async () => null,
            create: async () => {
              throw new Error('request should not be created');
            },
          },
          userJob: {
            findFirst: async () => ({
              id: 'user-job-1',
              scope: 'JOB',
              jobId: 'job-1',
              jobFamilyId: null,
              job: { id: 'job-1', title: 'Data Analyst', slug: 'data-analyst' },
              jobFamily: null,
              selectedJobs: [],
            }),
          },
        }),
    ),
    patch(currencyLedger, 'getDiamondsBalance', async () => 500),
  ];

  try {
    await assert.rejects(
      () =>
        resourceGenerationService.requestResourceGeneration(
          'user-1',
          { type: 'article', topic: 'Pivot tables', level: 'beginner' },
          'idem-low-wallet',
          'fr',
        ),
      (err: unknown) =>
        err instanceof serviceErrorUtils.ServiceError &&
        err.status === 409 &&
        err.code === MURYA_ERROR.NOT_ENOUGH_DIAMONDS,
    );
  } finally {
    restoreAll(restores);
  }
});

test('requestResourceGeneration returns the existing request for the same idempotency key without re-enqueueing', async () => {
  const existingRequest = {
    id: 'request-1',
    userId: 'user-1',
    userJobId: 'user-job-1',
    type: 'ARTICLE',
    topic: 'Pivot tables',
    level: 'beginner',
    lang: 'fr',
    status: 'QUEUED',
    costDiamonds: 1000,
    refunded: false,
    resourceId: null,
    errorCode: null,
    errorMessage: null,
  };

  const restores = [
    patch(
      db.prisma,
      '$transaction',
      async (callback: (tx: any) => Promise<unknown>) =>
        callback({
          resourceGenerationRequest: {
            findUnique: async () => existingRequest,
          },
        }),
    ),
    patch(currencyLedger, 'getDiamondsBalance', async () => 4200),
    patch(redisConfig, 'enqueueMciJob', async () => {
      throw new Error('enqueue should not be called for idempotent requests');
    }),
  ];

  try {
    const receipt = await resourceGenerationService.requestResourceGeneration(
      'user-1',
      { type: 'article', topic: 'Pivot tables', level: 'beginner' },
      'idem-existing',
      'fr',
    );

    assert.deepEqual(receipt, {
      requestId: 'request-1',
      status: 'QUEUED',
      type: 'article',
      topic: 'Pivot tables',
      level: 'beginner',
      userJobId: 'user-job-1',
      costDiamonds: 1000,
      wallet: { diamonds: 4200 },
    });
  } finally {
    restoreAll(restores);
  }
});

test('requestResourceGeneration marks the request as failed and refunds immediately when enqueueing fails', async () => {
  const createdRequest = {
    id: 'request-2',
    userId: 'user-1',
    userJobId: 'user-job-1',
    type: 'ARTICLE',
    topic: 'Pivot tables',
    level: 'beginner',
    lang: 'fr',
    status: 'QUEUED',
    costDiamonds: 1000,
    refunded: false,
    resourceId: null,
    errorCode: null,
    errorMessage: null,
  };
  const failedRequest = {
    ...createdRequest,
    status: 'FAILED',
    refunded: true,
    errorCode: 'ENQUEUE_FAILED',
    errorMessage: "Impossible d'enregistrer la génération dans la file Redis.",
  };

  let transactionCalls = 0;
  const ledgerDeltas: number[] = [];
  const realtimeEvents: unknown[] = [];
  const restores = [
    patch(
      db.prisma,
      '$transaction',
      async (callback: (tx: any) => Promise<unknown>) => {
        transactionCalls += 1;
        if (transactionCalls === 1) {
          return callback({
            resourceGenerationRequest: {
              findUnique: async () => null,
              create: async () => createdRequest,
            },
            userJob: {
              findFirst: async () => ({
                id: 'user-job-1',
                scope: 'JOB',
                jobId: 'job-1',
                jobFamilyId: null,
                job: {
                  id: 'job-1',
                  title: 'Data Analyst',
                  slug: 'data-analyst',
                },
                jobFamily: null,
                selectedJobs: [],
              }),
            },
          });
        }

        return callback({
          resourceGenerationRequest: {
            findUnique: async () => createdRequest,
            update: async () => failedRequest,
          },
        });
      },
    ),
    patch(currencyLedger, 'getDiamondsBalance', async () => 5000),
    patch(
      currencyLedger,
      'applyDiamondsLedgerDelta',
      async (_tx: any, entry: { delta: number }) => {
        ledgerDeltas.push(entry.delta);
        return entry.delta < 0 ? 4000 : 5000;
      },
    ),
    patch(redisConfig, 'enqueueMciJob', async () => false),
    patch(redisConfig, 'publishRedisRealtimeEvent', async (event: unknown) => {
      realtimeEvents.push(event);
      return true;
    }),
  ];

  try {
    const receipt = await resourceGenerationService.requestResourceGeneration(
      'user-1',
      { type: 'article', topic: 'Pivot tables', level: 'beginner' },
      'idem-enqueue-failure',
      'fr',
    );

    assert.deepEqual(ledgerDeltas, [-1000, 1000]);
    assert.deepEqual(receipt, {
      requestId: 'request-2',
      status: 'FAILED',
      type: 'article',
      topic: 'Pivot tables',
      level: 'beginner',
      userJobId: 'user-job-1',
      costDiamonds: 1000,
      wallet: { diamonds: 5000 },
    });
    assert.equal(realtimeEvents.length, 1);
    assert.deepEqual(realtimeEvents[0], {
      userId: 'user-1',
      eventType: 'content.failed',
      payload: {
        requestId: 'request-2',
        type: 'article',
        message: "Impossible d'enregistrer la génération dans la file Redis.",
        refunded: true,
        wallet: { diamonds: 5000 },
        errorCode: 'ENQUEUE_FAILED',
      },
    });
  } finally {
    restoreAll(restores);
  }
});

test('getResourceGenerationStatus exposes the terminal request state and wallet', async () => {
  const restores = [
    patch(db.prisma.resourceGenerationRequest, 'findFirst', async () => ({
      id: 'request-3',
      userId: 'user-1',
      userJobId: 'user-job-1',
      type: 'PODCAST',
      topic: 'Forecasting',
      level: 'advanced',
      lang: 'fr',
      status: 'FAILED',
      costDiamonds: 2000,
      refunded: true,
      resourceId: null,
      errorCode: 'TTS_FAILED',
      errorMessage: 'Le provider TTS est indisponible.',
    })),
    patch(currencyLedger, 'getDiamondsBalance', async () => 7300),
  ];

  try {
    const status = await resourceGenerationService.getResourceGenerationStatus(
      'user-1',
      'request-3',
    );

    assert.deepEqual(status, {
      id: 'request-3',
      status: 'FAILED',
      type: 'podcast',
      topic: 'Forecasting',
      level: 'advanced',
      resourceId: undefined,
      errorCode: 'TTS_FAILED',
      errorMessage: 'Le provider TTS est indisponible.',
      refunded: true,
      wallet: { diamonds: 7300 },
    });
  } finally {
    restoreAll(restores);
  }
});

test('globalSearch keeps successful sections when another section fails', async () => {
  const restores = [
    patch(db.prisma.job, 'findMany', async () => {
      throw new Error('jobs failed');
    }),
    patch(db.prisma.job, 'count', async () => 0),
    patch(db.prisma.user, 'findMany', async () => [
      {
        id: 'user-1',
        firstname: 'Jane',
        lastname: 'Doe',
        avatarUrl: null,
        createdAt: new Date('2026-03-16T00:00:00.000Z'),
        role: { name: 'Coach' },
      },
    ]),
    patch(db.prisma.user, 'count', async () => 1),
  ];

  try {
    const result = await searchService.globalSearch({
      userId: 'user-1',
      query: 'jane',
      limit: 5,
      includeTotal: true,
      sections: new Set(['jobs', 'users']),
      timeoutMs: 50,
    });

    assert.equal(result.errors.jobs, 'jobs failed');
    assert.equal(result.errors.users, null);
    assert.deepEqual(result.sections.jobs, {
      items: [],
      next_cursor: null,
      total: null,
    });
    assert.deepEqual(result.sections.users, {
      items: [
        {
          type: 'user',
          id: 'user-1',
          title: 'Jane Doe',
          subtitle: 'Coach',
          image_url: null,
          createdAt: new Date('2026-03-16T00:00:00.000Z'),
        },
      ],
      next_cursor: null,
      total: 1,
    });
  } finally {
    restoreAll(restores);
  }
});

test('globalSearch times out a slow section without crashing the whole response', async () => {
  const never = new Promise<never>(() => undefined);
  const restores = [
    patch(db.prisma.job, 'findMany', async () => never),
    patch(db.prisma.job, 'count', async () => 1),
  ];

  try {
    const result = await searchService.globalSearch({
      userId: 'user-1',
      query: 'backend',
      limit: 5,
      includeTotal: false,
      sections: new Set(['jobs']),
      timeoutMs: 10,
    });

    assert.equal(result.errors.jobs, 'Search timeout');
    assert.deepEqual(result.sections.jobs, {
      items: [],
      next_cursor: null,
      total: null,
    });
  } finally {
    restoreAll(restores);
  }
});

test('globalSearch resolves learning resource results when access filters are available', async () => {
  const restores = [
    patch(
      learningResourceAccess,
      'buildLearningResourceAccessWhere',
      async () => ({ id: { in: ['resource-1'] } }),
    ),
    patch(db.prisma.learningResource, 'findMany', async () => [
      {
        id: 'resource-1',
        title: 'Guide Murya',
        type: 'ARTICLE',
        source: 'SYSTEM_DEFAULT',
        thumbnailUrl: 'https://cdn.example.test/resource.png',
        createdAt: new Date('2026-03-16T00:00:00.000Z'),
      },
    ]),
    patch(db.prisma.learningResource, 'count', async () => 1),
    patch(
      translate,
      'getTranslationsMap',
      async () => new Map([['resource-1::title', 'Guide traduit']]),
    ),
  ];

  try {
    const result = await searchService.globalSearch({
      userId: 'user-1',
      query: 'guide',
      limit: 5,
      includeTotal: true,
      sections: new Set(['learningResources']),
      timeoutMs: 50,
      lang: 'fr',
    });

    assert.deepEqual(result.sections.learningResources, {
      items: [
        {
          type: 'learningResource',
          id: 'resource-1',
          title: 'Guide traduit',
          subtitle: 'article',
          image_url: 'https://cdn.example.test/resource.png',
          createdAt: new Date('2026-03-16T00:00:00.000Z'),
        },
      ],
      next_cursor: null,
      total: 1,
    });
    assert.equal(result.errors.learningResources, null);
  } finally {
    restoreAll(restores);
  }
});

test('resolveUploadDiskPath blocks path traversal attempts', () => {
  assert.throws(
    () => uploadService.resolveUploadDiskPath('/uploads/../secrets.txt'),
    (err: unknown) =>
      err instanceof Error && err.message === 'Path traversal blocked',
  );
});

test('deleteUpload removes the local file and cleans up empty parent directories', async () => {
  const uniqueDir = `unit-upload-${Date.now()}`;
  const nestedDir = path.join(process.cwd(), 'uploads', uniqueDir, 'nested');
  const filePath = path.join(nestedDir, 'proof.txt');
  const fileUrl = `/uploads/${uniqueDir}/nested/proof.txt`;
  const restores = [
    patch(db.prisma.uploadedFile, 'delete', async () => ({
      id: 'upload-1',
      file_url: fileUrl,
    })),
  ];

  await fs.mkdir(nestedDir, { recursive: true });
  await fs.writeFile(filePath, 'payload');

  try {
    const deleted = await uploadService.deleteUpload('upload-1');

    assert.equal(deleted.id, 'upload-1');
    await assert.rejects(() => fs.access(filePath));
    await assert.rejects(() => fs.access(nestedDir));
    await assert.rejects(() =>
      fs.access(path.join(process.cwd(), 'uploads', uniqueDir)),
    );
  } finally {
    await fs.rm(path.join(process.cwd(), 'uploads', uniqueDir), {
      recursive: true,
      force: true,
    });
    restoreAll(restores);
  }
});

test('getDiamondsBalance returns 0 when the ledger aggregate is empty', async () => {
  let aggregateArgs: unknown;
  const tx = {
    currencyLedger: {
      aggregate: async (args: unknown) => {
        aggregateArgs = args;
        return { _sum: { delta: null } };
      },
      create: async () => {
        throw new Error('currencyLedger.create should not be called');
      },
    },
    user: {
      update: async () => {
        throw new Error('user.update should not be called');
      },
    },
  };

  const balance = await currencyLedger.getDiamondsBalance(tx, 'user-1');

  assert.equal(balance, 0);
  assert.deepEqual(aggregateArgs, {
    where: { userId: 'user-1', currency: CurrencyType.DIAMONDS },
    _sum: { delta: true },
  });
});

test('syncUserDiamondsCache writes the computed balance back to the user cache', async () => {
  let updateArgs: unknown;
  const tx = {
    currencyLedger: {
      aggregate: async () => ({ _sum: { delta: 37 } }),
      create: async () => {
        throw new Error('currencyLedger.create should not be called');
      },
    },
    user: {
      update: async (args: unknown) => {
        updateArgs = args;
        return { diamonds: 37 };
      },
    },
  };

  const balance = await currencyLedger.syncUserDiamondsCache(tx, 'user-1');

  assert.equal(balance, 37);
  assert.deepEqual(updateArgs, {
    where: { id: 'user-1' },
    data: { diamonds: 37 },
  });
});

test('applyDiamondsLedgerDelta returns the current balance when delta is zero', async () => {
  let createCalled = false;
  let updateCalled = false;
  const tx = {
    currencyLedger: {
      aggregate: async () => ({ _sum: { delta: 12 } }),
      create: async () => {
        createCalled = true;
        return {};
      },
    },
    user: {
      update: async () => {
        updateCalled = true;
        return { diamonds: 12 };
      },
    },
  };

  const balance = await currencyLedger.applyDiamondsLedgerDelta(tx, {
    userId: 'user-1',
    delta: 0,
    reason: 'NOOP',
    refType: 'Test',
    refId: 'ref-0',
  });

  assert.equal(balance, 12);
  assert.equal(createCalled, false);
  assert.equal(updateCalled, false);
});

test('applyDiamondsLedgerDelta records positive deltas and increments the user cache', async () => {
  const createdAt = new Date('2026-03-16T00:00:00.000Z');
  let createArgs: unknown;
  let updateArgs: unknown;
  const tx = {
    currencyLedger: {
      aggregate: async () => ({ _sum: { delta: 0 } }),
      create: async (args: unknown) => {
        createArgs = args;
        return {};
      },
    },
    user: {
      update: async (args: unknown) => {
        updateArgs = args;
        return { diamonds: 15 };
      },
    },
  };

  const balance = await currencyLedger.applyDiamondsLedgerDelta(tx, {
    userId: 'user-1',
    delta: 15,
    reason: 'QUIZ_REWARD',
    refType: 'UserQuiz',
    refId: 'quiz-1',
    createdAt,
  });

  assert.equal(balance, 15);
  assert.deepEqual(createArgs, {
    data: {
      userId: 'user-1',
      currency: CurrencyType.DIAMONDS,
      delta: 15,
      reason: 'QUIZ_REWARD',
      refType: 'UserQuiz',
      refId: 'quiz-1',
      createdAt,
    },
  });
  assert.deepEqual(updateArgs, {
    where: { id: 'user-1' },
    data: { diamonds: { increment: 15 } },
    select: { diamonds: true },
  });
});

test('applyDiamondsLedgerDelta records negative deltas and decrements the user cache', async () => {
  let createArgs: unknown;
  let updateArgs: unknown;
  const tx = {
    currencyLedger: {
      aggregate: async () => ({ _sum: { delta: 0 } }),
      create: async (args: unknown) => {
        createArgs = args;
        return {};
      },
    },
    user: {
      update: async (args: unknown) => {
        updateArgs = args;
        return { diamonds: 8 };
      },
    },
  };

  const balance = await currencyLedger.applyDiamondsLedgerDelta(tx, {
    userId: 'user-1',
    delta: -4,
    reason: 'REWARD_PURCHASE',
    refType: 'RewardPurchase',
    refId: 'purchase-1',
  });

  assert.equal(balance, 8);
  assert.deepEqual(createArgs, {
    data: {
      userId: 'user-1',
      currency: CurrencyType.DIAMONDS,
      delta: -4,
      reason: 'REWARD_PURCHASE',
      refType: 'RewardPurchase',
      refId: 'purchase-1',
      createdAt: undefined,
    },
  });
  assert.deepEqual(updateArgs, {
    where: { id: 'user-1' },
    data: { diamonds: { decrement: 4 } },
    select: { diamonds: true },
  });
});

test('auditLogMiddleware skips non-mutative HTTP methods', async () => {
  let called = false;
  const nextSpy = createNextSpy();
  const { res, finish } = createAuditRes(200);
  const restores = [
    patch(auditLogService, 'createAuditLog', async () => {
      called = true;
      return true;
    }),
  ];

  try {
    auditLogMiddleware.auditLogMiddleware(
      createReq({
        method: 'GET',
        baseUrl: '/api/modules',
        path: '/modules',
        query: { limit: '10' },
      }),
      res,
      nextSpy.next,
    );

    assert.equal(nextSpy.called, 1);
    finish();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(called, false);
  } finally {
    restoreAll(restores);
  }
});

test('auditLogMiddleware records mutative requests with actor and routing metadata', async () => {
  const calls: unknown[] = [];
  const nextSpy = createNextSpy();
  const { res, finish } = createAuditRes(201);
  const restores = [
    patch(
      Date,
      'now',
      (() => {
        const values = [1000, 1125];
        return () => values.shift() ?? 1125;
      })(),
    ),
    patch(auditLogService, 'createAuditLog', async (data: unknown) => {
      calls.push(data);
      return true;
    }),
  ];

  try {
    auditLogMiddleware.auditLogMiddleware(
      createReq({
        method: 'POST',
        baseUrl: '/api/rewards',
        path: '/reward-1/purchase',
        params: { id: 'reward-1' },
        query: { quantity: '2' },
        route: { path: '/:id/purchase' } as any,
        ip: '127.0.0.1',
        headers: { 'user-agent': 'unit-test' },
        user: createActor({
          userId: 'admin-1',
          userRole: 'role-admin',
          isAdmin: true,
        }),
      }),
      res,
      nextSpy.next,
    );

    assert.equal(nextSpy.called, 1);
    finish();
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(calls, [
      {
        actorUserId: 'admin-1',
        actorRoleId: 'role-admin',
        isAdmin: true,
        method: 'POST',
        path: '/api/rewards/reward-1/purchase',
        route: '/api/rewards/:id/purchase',
        statusCode: 201,
        durationMs: 125,
        ip: '127.0.0.1',
        userAgent: 'unit-test',
        params: { id: 'reward-1' },
        query: { quantity: '2' },
      },
    ]);
  } finally {
    restoreAll(restores);
  }
});

test('auditLogMiddleware logs audit queue failures without breaking the request flow', async () => {
  const logs: unknown[][] = [];
  const nextSpy = createNextSpy();
  const { res, finish } = createAuditRes(204);
  const restores = [
    patch(auditLogService, 'createAuditLog', async () => {
      throw new Error('queue failed');
    }),
    patch(console, 'error', (...args: unknown[]) => {
      logs.push(args);
    }),
  ];

  try {
    auditLogMiddleware.auditLogMiddleware(
      createReq({
        method: 'DELETE',
        baseUrl: '/api/files',
        path: '/upload-1',
        route: { path: '/:id' } as any,
      }),
      res,
      nextSpy.next,
    );

    assert.equal(nextSpy.called, 1);
    finish();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(logs.length, 1);
    assert.equal(logs[0][0], 'auditLog error:');
    assert.equal((logs[0][1] as Error).message, 'queue failed');
  } finally {
    restoreAll(restores);
  }
});

test('generatePostQuizArticle enqueues article generation when Redis accepts the job', async () => {
  const enqueuedJobs: unknown[] = [];
  const restores = [
    patch(redisConfig, 'enqueueMciJob', async (job: unknown) => {
      enqueuedJobs.push(job);
      return true;
    }),
    patch(articleService, 'generateMarkdownArticleForLastQuiz', async () => {
      throw new Error('inline generation should not run when enqueue succeeds');
    }),
  ];

  try {
    const result = await userJobsService.generatePostQuizArticle(
      'user-job-1',
      'user-1',
      'fr',
    );

    assert.deepEqual(result, {
      generatedArticleId: null,
      articleEnqueueStatus: 'enqueued',
    });
    assert.deepEqual(enqueuedJobs, [
      {
        mode: 'legacy',
        type: 'article',
        userId: 'user-1',
        userJobId: 'user-job-1',
        lang: 'fr',
      },
    ]);
  } finally {
    restoreAll(restores);
  }
});

test('generatePostQuizArticle falls back to inline generation when enqueueing is unavailable', async () => {
  const restores = [
    patch(redisConfig, 'enqueueMciJob', async () => false),
    patch(articleService, 'generateMarkdownArticleForLastQuiz', async () => ({
      id: 'resource-1',
    })),
  ];

  try {
    const result = await userJobsService.generatePostQuizArticle(
      'user-job-1',
      'user-1',
      'fr',
    );

    assert.deepEqual(result, {
      generatedArticleId: 'resource-1',
      articleEnqueueStatus: 'generated_inline',
    });
  } finally {
    restoreAll(restores);
  }
});

test('generatePostQuizArticle returns an error status when both enqueue and inline generation fail', async () => {
  const restores = [
    patch(redisConfig, 'enqueueMciJob', async () => false),
    patch(
      articleService,
      'generateMarkdownArticleForLastQuiz',
      async () => null,
    ),
  ];

  try {
    const result = await userJobsService.generatePostQuizArticle(
      'user-job-1',
      'user-1',
      'fr',
    );

    assert.deepEqual(result, {
      generatedArticleId: null,
      articleEnqueueStatus: 'error',
    });
  } finally {
    restoreAll(restores);
  }
});

test('handleArticleGeneration forwards legacy job language to article generation', async () => {
  const capturedCalls: unknown[] = [];
  const restores = [
    patch(
      articleService,
      'generateMarkdownArticleForLastQuiz',
      async (...args: unknown[]) => {
        capturedCalls.push(args);
        return {
          id: 'resource-1',
          scope: 'USER_JOB',
          type: 'ARTICLE',
          title: 'English article',
          description: 'Generated in English',
        };
      },
    ),
  ];

  try {
    const event = await articleHandler.handleArticleGeneration({
      mode: 'legacy',
      type: 'article',
      userId: 'user-1',
      userJobId: 'user-job-1',
      lang: 'en',
    });

    assert.deepEqual(capturedCalls, [
      ['user-job-1', 'user-1', 'en', { notify: false }],
    ]);
    assert.deepEqual(event, {
      eventType: 'content.available',
      payload: {
        resourceId: 'resource-1',
        userJobId: 'user-job-1',
        scope: 'USER_JOB',
        type: 'ARTICLE',
        title: 'English article',
        description: 'Generated in English',
        auto_display: true,
      },
    });
  } finally {
    restoreAll(restores);
  }
});

test('generateMarkdownArticleForLastQuiz preserves AI markdown when metadata JSON is invalid', async () => {
  const createdResources: any[] = [];
  let chatCalls = 0;
  let structuredCalls = 0;

  const restores = [
    patch(userJobsService, 'getOwnedUserJobOrThrow', async () => ({
      id: 'user-job-1',
      jobFamily: { name: 'Technicien reseau' },
    })),
    patch(db.prisma.user, 'findUnique', async () => ({
      preferredLangCode: 'fr',
    })),
    patch(db.prisma.userQuiz, 'findFirst', async () => ({
      quiz: {
        title: 'Quiz de diagnostic',
        job: { title: 'Technicien reseau' },
      },
      totalScore: 6,
      maxScore: 10,
      percentage: 60,
      completedAt: new Date('2026-03-24T17:47:31.000Z'),
      competencyHistories: [
        {
          percentage: 35,
          userJobCompetency: {
            competency: {
              name: 'Diagnostic',
              type: 'TECHNICAL',
              level: 'BEGINNER',
            },
          },
        },
        {
          percentage: 55,
          userJobCompetency: {
            competency: {
              name: 'Resolution',
              type: 'TECHNICAL',
              level: 'INTERMEDIATE',
            },
          },
        },
      ],
      answers: [
        {
          isCorrect: false,
          question: {
            competency: { name: 'Diagnostic' },
            text: 'Quelle verification faire en premier sur un incident reseau ?',
            responses: [{ isCorrect: true, text: 'Verifier la connectivite' }],
          },
          options: [{ response: { text: 'Redemarrer sans verifier' } }],
          freeTextAnswer: null,
        },
        {
          isCorrect: true,
          question: {
            competency: { name: 'Documentation' },
            text: 'Quand faut-il documenter une intervention ?',
            responses: [],
          },
          options: [],
          freeTextAnswer: null,
        },
      ],
    })),
    patch(litellmAdapter.litellmClient, 'chat', async () => {
      chatCalls += 1;
      return '## Diagnostic\n\nCommence par verifier les signaux de connectivite avant toute action corrective.';
    }),
    patch(litellmAdapter.litellmClient, 'chatStructured', async () => {
      structuredCalls += 1;
      throw new SyntaxError('Unterminated string in JSON at position 112');
    }),
    patch(db.prisma.userJob, 'findUnique', async () => ({
      jobId: 'job-1',
      jobFamilyId: null,
    })),
    patch(db.prisma.learningResource, 'create', async ({ data }: any) => {
      createdResources.push(data);
      return {
        id: 'resource-1',
        scope: data.scope,
        type: data.type,
        title: data.title,
        description: data.description,
      };
    }),
    patch(redisConfig, 'publishRedisRealtimeEvent', async () => true),
    patch(db.prisma.learningResource, 'findUnique', async () => ({
      id: 'resource-1',
      title: createdResources[0]?.title,
      description: createdResources[0]?.description,
      content: createdResources[0]?.content,
      estimatedDuration: createdResources[0]?.estimatedDuration,
      createdBy: { id: 'user-1' },
    })),
  ];

  try {
    const result = await articleService.generateMarkdownArticleForLastQuiz(
      'user-job-1',
      'user-1',
    );

    assert.equal(chatCalls, 1);
    assert.equal(structuredCalls, 1);
    assert.equal(createdResources.length, 1);
    assert.match(
      createdResources[0].content,
      /Commence par verifier les signaux/,
    );
    assert.doesNotMatch(createdResources[0].content, /Ce qu'il faut renforcer/);
    assert.equal(createdResources[0].estimatedDuration, 180);
    assert.match(createdResources[0].title, /Plan de progression/);
    assert.equal(result?.id, 'resource-1');
  } finally {
    restoreAll(restores);
  }
});

test('generatePodcastAudio synthesizes segments concurrently with a bounded worker pool', async () => {
  const previousConcurrency = process.env.MCI_MEDIA_SEGMENT_CONCURRENCY;
  process.env.MCI_MEDIA_SEGMENT_CONCURRENCY = '2';

  let activeSyntheses = 0;
  let maxConcurrentSyntheses = 0;
  const restores = [
    patch(
      elevenlabsService,
      'synthesizeSpeechWithElevenLabsEu',
      async ({ text }: { text: string }) => {
        activeSyntheses += 1;
        maxConcurrentSyntheses = Math.max(
          maxConcurrentSyntheses,
          activeSyntheses,
        );
        await sleep(20);
        activeSyntheses -= 1;
        return {
          audioBuffer: Buffer.from(text),
          voiceId: `voice-${text}`,
          provider: 'ElevenLabs EU',
          contentType: 'audio/mpeg',
        };
      },
    ),
    patch(fsPromises, 'writeFile', async () => undefined),
    patch(mediaRenderService, 'createSilenceMp3', async () => undefined),
    patch(mediaRenderService, 'concatAudioFiles', async () => undefined),
    patch(mediaRenderService, 'probeMediaDurationSeconds', async () => 42),
    patch(objectStorageService, 'uploadFileToObjectStorage', async () => ({
      key: 'resources/request-1/podcast.mp3',
      url: 'https://example.test/podcast.mp3',
    })),
  ];

  try {
    const result = await onDemandGenerationService.generatePodcastAudio({
      request: { id: 'request-1' } as any,
      output: {
        languageCode: 'fr',
        segments: [
          { index: 0, text: 'segment-0', voiceHint: null, pauseMs: 0 },
          { index: 1, text: 'segment-1', voiceHint: null, pauseMs: 0 },
          { index: 2, text: 'segment-2', voiceHint: null, pauseMs: 0 },
        ],
      } as any,
      tempDir: '/tmp',
    });

    assert.equal(maxConcurrentSyntheses, 2);
    assert.equal(result.durationSeconds, 42);
    assert.deepEqual(result.voiceIds, [
      'voice-segment-0',
      'voice-segment-1',
      'voice-segment-2',
    ]);
    assert.equal(result.uploaded.url, 'https://example.test/podcast.mp3');
  } finally {
    restoreAll(restores);
    if (previousConcurrency === undefined) {
      delete process.env.MCI_MEDIA_SEGMENT_CONCURRENCY;
    } else {
      process.env.MCI_MEDIA_SEGMENT_CONCURRENCY = previousConcurrency;
    }
  }
});

test('generateVideoAssets overlaps independent stages and uploads assets concurrently', async () => {
  const previousConcurrency = process.env.MCI_MEDIA_SEGMENT_CONCURRENCY;
  process.env.MCI_MEDIA_SEGMENT_CONCURRENCY = '2';

  let activeSyntheses = 0;
  let maxConcurrentSyntheses = 0;
  let activeUploads = 0;
  let maxConcurrentUploads = 0;
  let concatStartedAt = 0;
  let concatEndedAt = 0;
  let renderStartedAt = 0;
  let renderEndedAt = 0;

  const restores = [
    patch(mediaRenderService, 'assertFfmpegAvailable', async () => undefined),
    patch(
      elevenlabsService,
      'synthesizeSpeechWithElevenLabsEu',
      async ({ text }: { text: string }) => {
        activeSyntheses += 1;
        maxConcurrentSyntheses = Math.max(
          maxConcurrentSyntheses,
          activeSyntheses,
        );
        await sleep(20);
        activeSyntheses -= 1;
        return {
          audioBuffer: Buffer.from(text),
          voiceId: `voice-${text}`,
          provider: 'ElevenLabs EU',
          contentType: 'audio/mpeg',
        };
      },
    ),
    patch(fsPromises, 'writeFile', async () => undefined),
    patch(
      mediaRenderService,
      'probeMediaDurationSeconds',
      async (inputPath: string) => {
        if (inputPath.endsWith('video.mp4')) {
          await sleep(10);
          return 64;
        }
        await sleep(5);
        return 6;
      },
    ),
    patch(mediaRenderService, 'concatAudioFiles', async () => {
      concatStartedAt = Date.now();
      await sleep(30);
      concatEndedAt = Date.now();
    }),
    patch(mediaRenderService, 'renderSlidesVideo', async () => {
      renderStartedAt = Date.now();
      await sleep(30);
      renderEndedAt = Date.now();
    }),
    patch(mediaRenderService, 'muxVideoWithAudio', async () => undefined),
    patch(mediaRenderService, 'extractVideoThumbnail', async () => {
      await sleep(10);
    }),
    patch(
      objectStorageService,
      'uploadFileToObjectStorage',
      async ({ key }: { key: string }) => {
        activeUploads += 1;
        maxConcurrentUploads = Math.max(maxConcurrentUploads, activeUploads);
        await sleep(20);
        activeUploads -= 1;
        return {
          key,
          url: `https://example.test/${key}`,
        };
      },
    ),
  ];

  try {
    const result = await onDemandGenerationService.generateVideoAssets({
      request: { id: 'request-2' } as any,
      output: {
        languageCode: 'fr',
        scenes: [
          {
            index: 0,
            slideTitle: 'Intro',
            bullets: ['a', 'b'],
            narration: 'scene-0',
            visualHint: 'hint-0',
            durationSeconds: 5,
          },
          {
            index: 1,
            slideTitle: 'Middle',
            bullets: ['c', 'd'],
            narration: 'scene-1',
            visualHint: 'hint-1',
            durationSeconds: 5,
          },
          {
            index: 2,
            slideTitle: 'End',
            bullets: ['e', 'f'],
            narration: 'scene-2',
            visualHint: 'hint-2',
            durationSeconds: 5,
          },
        ],
      } as any,
      tempDir: '/tmp',
    });

    assert.equal(maxConcurrentSyntheses, 2);
    assert.ok(concatStartedAt > 0);
    assert.ok(renderStartedAt > 0);
    assert.ok(
      concatStartedAt < renderEndedAt && renderStartedAt < concatEndedAt,
    );
    assert.equal(maxConcurrentUploads, 2);
    assert.equal(result.durationSeconds, 64);
    assert.deepEqual(result.voiceIds, [
      'voice-scene-0',
      'voice-scene-1',
      'voice-scene-2',
    ]);
    assert.equal(
      result.videoUpload.url,
      'https://example.test/resources/request-2/video.mp4',
    );
    assert.equal(
      result.thumbnailUpload.url,
      'https://example.test/resources/request-2/thumbnail.jpg',
    );
  } finally {
    restoreAll(restores);
    if (previousConcurrency === undefined) {
      delete process.env.MCI_MEDIA_SEGMENT_CONCURRENCY;
    } else {
      process.env.MCI_MEDIA_SEGMENT_CONCURRENCY = previousConcurrency;
    }
  }
});

test('createJobWithCompetencies rejects payloads with fewer than 10 unique competencies', async () => {
  const sparseCompetencies = [
    { name: 'SQL Modeling', slug: 'sql-modeling' },
    { name: 'Cloud Security', slug: 'cloud-security' },
    { name: 'Data Viz', slug: 'data-viz' },
    { name: 'ETL Design', slug: 'etl-design' },
    { name: 'Stakeholder Writing', slug: 'stakeholder-writing' },
  ];

  const sparsePayload = {
    jobTitle: 'Sparse Track',
    slug: 'sparse-track',
    jobDescription: 'A track with too few competencies for daily quizzes',
    families: Array.from({ length: 5 }, (_, index) => ({
      name: `Family ${index + 1}`,
      slug: `family-${index + 1}`,
      competencies: [
        {
          name: sparseCompetencies[index].name,
          slug: sparseCompetencies[index].slug,
          kind: 'savoirfaire',
          acquisitionLevel: 'facile',
        },
      ],
      subFamilies: [],
    })),
  };

  const restores = [
    patch(
      db.prisma,
      '$transaction',
      async (callback: (tx: any) => Promise<unknown>) =>
        callback({
          competency: {
            findMany: async () => [],
          },
        }),
    ),
  ];

  try {
    await assert.rejects(
      () => jobsService.createJobWithCompetencies(sparsePayload),
      (err: unknown) =>
        err instanceof serviceErrorUtils.ServiceError &&
        err.status === 400 &&
        err.code === MURYA_ERROR.INVALID_REQUEST &&
        err.message.includes('at least 10 unique competencies'),
    );
  } finally {
    restoreAll(restores);
  }
});

test('user job scoring internals keep family kiviats bounded to documented ranges', () => {
  const competencyIds = Array.from(
    { length: 15 },
    (_, index) => `comp-${index + 1}`,
  );
  const masteryByAllCompetencyId = new Map(
    competencyIds.map((competencyId) => [
      competencyId,
      { masteryNow: 0.8, mastery30d: 0.8 },
    ]),
  );

  const result = userJobsService.__userJobsInternals.computeFamilyKiviatScores(
    competencyIds,
    masteryByAllCompetencyId,
    1,
  );

  assertClose(result.masteryAvg0to1, 0.8);
  assertClose(result.continuous0to10, 8);
  assertClose(result.rawScore0to10, 8);
  assertClose(result.radarScore0to5, 4);
});

test('user job scoring internals scale league tiers with the attainable family total', () => {
  const result = userJobsService.__userJobsInternals.resolveLeagueFromRadarRows(
    [
      { rawScore0to10: 10 },
      { rawScore0to10: 10 },
      { rawScore0to10: 10 },
      { rawScore0to10: 10 },
      { rawScore0to10: 10 },
    ],
  );

  assert.equal(result.nextTier, LeagueTier.CHALLENGER);
  assert.equal(result.nextLeaguePoints, 50);
});

test('user job scoring internals normalize time bonus to question points', () => {
  const fullSpeedBonus = userJobsService.__userJobsInternals.getTimeBonusPoints(
    30,
    0,
    10,
  );
  const halfSpeedBonus = userJobsService.__userJobsInternals.getTimeBonusPoints(
    30,
    15,
    10,
  );
  const lateBonus = userJobsService.__userJobsInternals.getTimeBonusPoints(
    30,
    45,
    10,
  );

  assert.equal(fullSpeedBonus, 10);
  assert.equal(halfSpeedBonus, 5);
  assert.equal(lateBonus, 0);
});

test('user job scoring internals adapt IRT and HLR updates using uncertainty and elapsed time', () => {
  const maxLearningRate =
    userJobsService.__userJobsInternals.getAdaptiveIrtLearningRate(1);
  const reducedLearningRate =
    userJobsService.__userJobsInternals.getAdaptiveIrtLearningRate(0.04);
  const shortLagHalfLife =
    userJobsService.__userJobsInternals.computeNextHalfLifeDays(2, 1, 60 * 60);
  const longLagHalfLife =
    userJobsService.__userJobsInternals.computeNextHalfLifeDays(
      2,
      1,
      5 * 24 * 60 * 60,
    );
  const midRecallHalfLife =
    userJobsService.__userJobsInternals.computeNextHalfLifeDays(
      2,
      0.55,
      24 * 60 * 60,
    );
  const failedRecallHalfLife =
    userJobsService.__userJobsInternals.computeNextHalfLifeDays(2, 0, 60 * 60);

  assertClose(maxLearningRate, 0.1);
  assertClose(reducedLearningRate, 0.02);
  assert.ok(longLagHalfLife > shortLagHalfLife);
  assert.ok(midRecallHalfLife >= 2);
  assert.ok(failedRecallHalfLife < 2);
});

test('user job scoring internals distinguish promotions from demotions in league history', () => {
  assert.equal(
    userJobsService.__userJobsInternals.getLeagueHistoryReason(
      LeagueTier.SILVER,
      LeagueTier.GOLD,
    ),
    'PROMOTED',
  );
  assert.equal(
    userJobsService.__userJobsInternals.getLeagueHistoryReason(
      LeagueTier.GOLD,
      LeagueTier.SILVER,
    ),
    'DEMOTED',
  );
});

test('user job scoring internals keep mastery blending smooth after day 30', () => {
  const dayZeroWeight =
    userJobsService.__userJobsInternals.getMasteryBlendWeight(0);
  const dayThirtyWeight =
    userJobsService.__userJobsInternals.getMasteryBlendWeight(30);
  const dayThirtyOneWeight =
    userJobsService.__userJobsInternals.getMasteryBlendWeight(31);

  assertClose(dayZeroWeight, 1);
  assert.ok(dayThirtyWeight > 0.36 && dayThirtyWeight < 0.37);
  assert.ok(dayThirtyOneWeight > 0);
  assert.ok(dayThirtyOneWeight < dayThirtyWeight);
});

test('user job scoring internals promote family levels at exact thresholds', () => {
  const targets = {
    beginner: 1.5,
    junior: 2.5,
    mid: 3.5,
    senior: 4.5,
  };

  assert.equal(
    userJobsService.__userJobsInternals.resolveFamilyProgressionLevel(1.5, targets),
    JobProgressionLevel.JUNIOR,
  );
  assert.equal(
    userJobsService.__userJobsInternals.resolveFamilyProgressionLevel(2.5, targets),
    JobProgressionLevel.MIDLEVEL,
  );
  assert.equal(
    userJobsService.__userJobsInternals.resolveFamilyProgressionLevel(3.5, targets),
    JobProgressionLevel.SENIOR,
  );
});

test('user job scoring internals treat zero targets as neutral ratings', () => {
  const rating =
    userJobsService.__userJobsInternals.computeCompetencyRating(0.12, 0);

  assert.equal(rating, CompetencyRating.MOYEN);
});
