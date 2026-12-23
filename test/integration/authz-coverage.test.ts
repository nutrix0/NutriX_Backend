/**
 * Authorization coverage across the whole API, driven by the route table and the OpenAPI document:
 *  - every Express route is documented, and every documented operation exists;
 *  - every operation is either on the explicit public allowlist or refuses anonymous callers (401);
 *  - every staff route refuses a normal user and a staff token without an MFA admin session;
 *  - spot checks that one user can't read or change another user's records (IDOR).
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Express, Router } from 'express';
import type { Db } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServices, type Services } from '../../src/container.js';
import { connectMongo, disconnectMongo } from '../../src/core/db/mongo.js';
import { TokenService } from '../../src/modules/auth/tokens.js';
import { Payment } from '../../src/modules/billing/billing.models.js';
import { importNutrition } from '../../src/modules/nutrition/nutrition-import.js';
import { Food, Recipe } from '../../src/modules/nutrition/food.model.js';
import { importExercises } from '../../src/modules/workouts/exercise-import.js';
import { Exercise } from '../../src/modules/workouts/exercise.model.js';
import { buildV1Router } from '../../src/routes.js';
import {
  ADULT_DOB,
  CURRENT_CONSENTS,
  testAdapters,
  testServicesEnv,
} from '../helpers/auth-fixtures.js';
import { buildTestApp, silentLogger } from '../helpers/fixtures.js';

interface Migration {
  up: (db: Db) => Promise<void>;
}

/**
 * Operations anyone may call. Adding to this list is a security decision: each entry needs a
 * reason (rate limits, signatures or tokens in the body, public content).
 */
const PUBLIC = new Set([
  'GET /healthz',
  'GET /readyz',
  'GET /v1/config/app',
  // Credentials or one-time tokens travel in the body; all are rate limited.
  'POST /v1/auth/register',
  'POST /v1/auth/login',
  'POST /v1/auth/google',
  'POST /v1/auth/refresh',
  'POST /v1/auth/logout',
  'POST /v1/auth/password/forgot',
  'POST /v1/auth/password/reset',
  'POST /v1/admin/auth/login',
  'POST /v1/auth/mfa/password',
  'POST /v1/auth/mfa/enrol',
  'POST /v1/auth/mfa/verify',
  'POST /v1/admin/auth/invite/accept',
  'POST /v1/public/deletion-requests',
  'POST /v1/public/deletion-requests/confirm',
  // Published content and documents.
  'GET /v1/legal/{doc}',
  'GET /v1/health-profile/questionnaire',
  'GET /v1/public/exercises',
  'GET /v1/public/exercises/{idOrSlug}',
  'GET /v1/public/foods',
  'GET /v1/public/foods/{idOrSlug}',
  'GET /v1/public/recipes',
  'GET /v1/public/recipes/{idOrSlug}',
  'GET /v1/public/sitemap',
  'GET /v1/billing/plans',
  // Optional auth: personalised when signed in, defaults otherwise.
  'GET /v1/ads/config',
  // Authenticated by provider signatures (HMAC, Google OIDC, ECDSA), not by a session.
  'POST /v1/webhooks/razorpay',
  'POST /v1/webhooks/play-rtdn',
  'GET /v1/webhooks/admob-ssv',
]);

/** Staff routes that are part of signing in, so they can't require an admin session. */
const ADMIN_SIGN_IN = new Set(['POST /v1/admin/auth/login', 'POST /v1/admin/auth/invite/accept']);

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
const openapi = JSON.parse(readFileSync('docs/openapi.json', 'utf8')) as {
  paths: Record<string, Record<string, { security?: unknown[] }>>;
};
const OPERATIONS = Object.entries(openapi.paths).flatMap(([p, item]) =>
  METHODS.filter((m) => item[m]).map((m) => ({
    key: `${m.toUpperCase()} ${p}`,
    method: m,
    path: p,
    documentedSecurity: Boolean(item[m]?.security?.length),
  })),
);

/** A concrete URL for a templated path; ids are valid but belong to nobody. */
const concrete = (p: string) =>
  p.replace(/\{([^}]+)\}/g, (_m, name: string) => {
    if (/date/i.test(name)) return '2027-01-04';
    if (name === 'type') return 'foods';
    if (name === 'key' || name === 'idOrSlug') return 'almonds';
    if (name === 'doc') return 'terms';
    if (name === 'purpose') return 'ai_memory';
    if (name === 'revision') return '1';
    if (name === 'weekStart') return '2027-01-04';
    return new mongoose.Types.ObjectId().toHexString();
  });

interface Layer {
  route?: { path: string | string[]; methods: Record<string, boolean> };
  handle?: { stack?: Layer[] };
}

/** Every route in an Express router, as "METHOD /path" in OpenAPI style. */
function routeTable(router: Router, prefix = ''): string[] {
  const out: string[] = [];
  for (const layer of (router as unknown as { stack: Layer[] }).stack) {
    if (layer.route) {
      const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      for (const p of paths) {
        for (const [method, on] of Object.entries(layer.route.methods)) {
          if (!on || method === '_all') continue;
          const openApiPath = `${prefix}${p}`.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
          out.push(`${method.toUpperCase()} ${openApiPath}`);
        }
      }
    } else if (layer.handle?.stack) {
      out.push(...routeTable(layer.handle as unknown as Router, prefix));
    }
  }
  return out;
}

let replSet: MongoMemoryReplSet;
let services: Services;
let app: Express;
let tokens: TokenService;

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  await connectMongo(
    {
      MONGODB_URI: replSet.getUri(),
      MONGODB_DB_NAME: 'nutrix_authz_test',
      MONGODB_MAX_POOL_SIZE: 5,
      NODE_ENV: 'test',
    },
    silentLogger,
    'nutrix-test',
  );
  const db = mongoose.connection.db!;
  for (const file of readdirSync('migrations')
    .filter((f) => f.endsWith('.js'))
    .sort()) {
    await ((await import(path.resolve('migrations', file))) as Migration).up(db);
  }
  await importExercises(Exercise, JSON.parse(readFileSync('content/exercises.json', 'utf8')), {
    reviewedBy: 'test',
  });
  await importNutrition(
    { foods: Food, recipes: Recipe },
    JSON.parse(readFileSync('content/foods.json', 'utf8')),
    JSON.parse(readFileSync('content/recipes.json', 'utf8')),
    { reviewedBy: 'test' },
  );
  const env = testServicesEnv();
  services = buildServices(env, silentLogger, testAdapters());
  tokens = new TokenService({
    privateKeyPemBase64: env.JWT_PRIVATE_KEY,
    keyId: env.JWT_KEY_ID,
    previousPublicKeysJson: env.JWT_PREVIOUS_PUBLIC_KEYS,
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
    accessTokenTtlSec: env.ACCESS_TOKEN_TTL_SEC,
  });
  app = buildTestApp({ services });
}, 180_000);

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

describe('route table and OpenAPI', () => {
  it('documents every route, and every documented operation exists', () => {
    const v1 = buildV1Router({
      systemConfig: undefined as never,
      services,
      limiter: () => (_req, _res, next) => {
        next();
      },
      openApi: { enabled: false, title: 'x', version: 'x' },
    });
    // One documented operation per onboarding step (each has its own body schema).
    const steps = OPERATIONS.filter((o) => o.path.startsWith('/v1/onboarding/steps/'));
    const routes = new Set(
      ['GET /healthz', 'GET /readyz', ...routeTable(v1, '/v1')].flatMap((r) =>
        r === 'PATCH /v1/onboarding/steps/{step}' ? steps.map((o) => o.key) : [r],
      ),
    );
    const documented = new Set(OPERATIONS.map((o) => o.key));
    expect(routes.size).toBeGreaterThan(150);
    expect([...routes].filter((r) => !documented.has(r)).sort()).toEqual([]);
    expect([...documented].filter((r) => !routes.has(r)).sort()).toEqual([]);
  });

  it('documents security exactly for the operations that are not on the public allowlist', () => {
    const undocumented = OPERATIONS.filter((o) => !o.documentedSecurity).map((o) => o.key);
    expect(new Set(undocumented)).toEqual(PUBLIC);
  });
});

describe('anonymous callers', () => {
  it('get 401 from every operation that is not public', async () => {
    const leaks: string[] = [];
    for (const op of OPERATIONS) {
      if (PUBLIC.has(op.key)) continue;
      const res = await request(app)[op.method](concrete(op.path)).send({});
      if (res.status !== 401) leaks.push(`${op.key} → ${res.status}`);
    }
    expect(leaks).toEqual([]);
  }, 120_000);

  it('get 401 with a forged or malformed bearer token', async () => {
    for (const auth of [
      'Bearer not-a-jwt',
      'Bearer eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.',
      'Basic Zm9vOmJhcg==',
    ]) {
      const res = await request(app).get('/v1/me').set('Authorization', auth);
      expect(res.status, auth).toBe(401);
    }
  });
});

describe('staff routes', () => {
  const ADMIN_OPS = OPERATIONS.filter(
    (o) => o.path.startsWith('/v1/admin/') && !ADMIN_SIGN_IN.has(o.key),
  );

  it('refuse a signed-in normal user and a staff token without an MFA admin session', async () => {
    expect(ADMIN_OPS.length).toBeGreaterThan(40);
    const user = await signUp('staff-probe@example.com');
    const { token: staffish } = await tokens.signAccessToken({
      userId: new mongoose.Types.ObjectId().toHexString(),
      sessionId: new mongoose.Types.ObjectId().toHexString(),
      role: 'super_admin',
    });
    const leaks: string[] = [];
    for (const op of ADMIN_OPS) {
      for (const [who, bearer] of [
        ['user', user.token],
        ['staff without MFA session', staffish],
      ] as const) {
        const res = await request(app)
          [op.method](concrete(op.path))
          .set('Authorization', `Bearer ${bearer}`)
          .send({});
        if (res.status !== 401 && res.status !== 403)
          leaks.push(`${op.key} as ${who} → ${res.status}`);
        if (who === 'staff without MFA session' && res.body.code !== 'MFA_REQUIRED')
          leaks.push(`${op.key} as ${who} → ${res.body.code as string}`);
      }
    }
    expect(leaks).toEqual([]);
  }, 180_000);
});

// ---------------------------------------------------------------------------------------------
// IDOR spot checks
// ---------------------------------------------------------------------------------------------

async function signUp(email: string) {
  const res = await request(app).post('/v1/auth/register').send({
    email,
    password: 'correct horse battery',
    dob: ADULT_DOB,
    consents: CURRENT_CONSENTS,
    timezone: 'Asia/Kolkata',
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return {
    token: res.body.accessToken as string,
    auth: { Authorization: `Bearer ${res.body.accessToken as string}` },
    userId: res.body.user.id as string,
  };
}

const STEPS = {
  basics: { displayName: 'Asha', sexForCalc: 'female' },
  body: { heightCm: 162, currentWeightKg: 68 },
  goal: { goal: 'weight_loss', targetWeightKg: 60 },
  activity: { activityLevel: 'light', experience: 'beginner' },
  workout: {
    location: 'home',
    daysPerWeek: 3,
    sessionMinutes: 30,
    equipment: ['dumbbells', 'yoga_mat'],
  },
  diet: { type: 'vegetarian', mealsPerDay: 4, budget: 'medium' },
};

describe("one user can't reach another user's records", () => {
  it('sessions, plans, logs, tickets, notifications and payments', async () => {
    const asha = await signUp('asha@example.com');
    const ravi = await signUp('ravi@example.com');
    for (const [step, data] of Object.entries(STEPS)) {
      await request(app)
        .patch(`/v1/onboarding/steps/${step}`)
        .set(asha.auth)
        .send(data)
        .expect(200);
    }
    await request(app).post('/v1/onboarding/complete').set(asha.auth).expect(200);

    // Asha's records.
    const sessions = await request(app).get('/v1/auth/sessions').set(asha.auth).expect(200);
    const ashaSession = (sessions.body.items ?? sessions.body.sessions ?? sessions.body)[0]
      .id as string;
    const mealPlan = (await request(app).get('/v1/meal-plans/current').set(asha.auth).expect(200))
      .body;
    const workoutPlan = (
      await request(app).get('/v1/workout-plans/active').set(asha.auth).expect(200)
    ).body;
    const exercise = await Exercise.findOne({ slug: 'goblet-squat' }).lean();
    const started = new Date(Date.now() - 2 * 3_600_000);
    const workout = await request(app)
      .post('/v1/workout-sessions/sync')
      .set(asha.auth)
      .set('Idempotency-Key', ulid())
      .send({
        sessions: [
          {
            clientId: ulid(),
            startedAt: started.toISOString(),
            endedAt: new Date(started.getTime() + 30 * 60_000).toISOString(),
            status: 'completed',
            exercises: [
              {
                exerciseId: String(exercise!._id),
                sets: [{ clientSetId: 's0', setType: 'working', weightKg: 10, reps: 10 }],
              },
            ],
            clientUpdatedAt: new Date().toISOString(),
          },
        ],
      })
      .expect(200);
    const workoutId = (workout.body.results[0].id ?? workout.body.results[0].serverId) as string;
    const food = await Food.findOne({ slug: 'almonds' }).lean();
    const now = new Date().toISOString();
    const log = await request(app)
      .post('/v1/nutrition/sync')
      .set(asha.auth)
      .set('Idempotency-Key', ulid())
      .send({
        foodEntries: [
          {
            clientId: ulid(),
            localDate: now.slice(0, 10),
            slot: 'breakfast',
            kind: 'food',
            itemId: String(food!._id),
            servingKey: '100g',
            quantity: 1,
            source: 'search',
            loggedAt: now,
            clientUpdatedAt: now,
          },
        ],
      })
      .expect(200);
    const entryId = (log.body.foodResults[0].id ?? log.body.foodResults[0].serverId) as string;
    const ticket = await request(app)
      .post('/v1/support/tickets')
      .set(asha.auth)
      .send({ subject: 'Private question', message: 'About my plan', category: 'nutrition' })
      .expect(201);
    const payment = await Payment.create({
      userId: new mongoose.Types.ObjectId(asha.userId),
      provider: 'razorpay',
      externalId: `pay_${ulid()}`,
      subscriptionId: null,
      planId: 'premium_monthly',
      amountPaise: 2900,
      refundedPaise: 0,
      currency: 'INR',
      status: 'captured',
      method: 'card',
      failureReason: null,
      paidAt: new Date(),
      receiptNumber: 'NX-TEST-1',
      subjectHash: null,
      erasedAt: null,
    });

    // Sanity: Asha can read her own.
    await request(app).get(`/v1/workout-sessions/${workoutId}`).set(asha.auth).expect(200);
    await request(app)
      .get(`/v1/support/tickets/${ticket.body.id as string}`)
      .set(asha.auth)
      .expect(200);

    // Ravi gets "not found" for every one of them, and changes nothing.
    const attempts: [string, string][] = [
      ['delete', `/v1/auth/sessions/${ashaSession}`],
      ['get', `/v1/meal-plans/${mealPlan.id as string}`],
      ['get', `/v1/meal-plans/${mealPlan.id as string}/shopping-list`],
      ['get', `/v1/workout-plans/${workoutPlan.id as string}`],
      ['delete', `/v1/workout-plans/${workoutPlan.id as string}`],
      ['get', `/v1/workout-sessions/${workoutId}`],
      ['delete', `/v1/workout-sessions/${workoutId}`],
      ['delete', `/v1/nutrition/entries/${entryId}`],
      ['get', `/v1/support/tickets/${ticket.body.id as string}`],
      ['post', `/v1/support/tickets/${ticket.body.id as string}/messages`],
      ['get', `/v1/billing/payments/${String(payment._id)}/receipt.pdf`],
    ];
    const leaks: string[] = [];
    for (const [method, url] of attempts) {
      const res = await request(app)[method as 'get'](url).set(ravi.auth).send({ message: 'hi' });
      if (res.status !== 404) leaks.push(`${method.toUpperCase()} ${url} → ${res.status}`);
    }
    expect(leaks).toEqual([]);

    // Still intact for Asha.
    await request(app).get(`/v1/workout-sessions/${workoutId}`).set(asha.auth).expect(200);
    const mine = await request(app).get('/v1/auth/sessions').set(asha.auth).expect(200);
    expect(JSON.stringify(mine.body)).toContain(ashaSession);
  }, 120_000);
});
