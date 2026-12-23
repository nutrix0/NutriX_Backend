import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Express } from 'express';
import type { Db } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildServices, type Services } from '../../src/container.js';
import { connectMongo, disconnectMongo } from '../../src/core/db/mongo.js';
import { buildAdapters } from '../../src/modules/cms/adapters.js';
import type { ContentAuditEvent } from '../../src/modules/cms/audit.js';
import { cmsUpdates, mergeEntries } from '../../src/modules/cms/content-export.js';
import type { RevalidationRequest } from '../../src/modules/cms/revalidate.js';
import { ContentRevision, ContentVersion } from '../../src/modules/cms/revision.model.js';
import { TokenService } from '../../src/modules/auth/tokens.js';
import { Food, Recipe } from '../../src/modules/nutrition/food.model.js';
import { importNutrition } from '../../src/modules/nutrition/nutrition-import.js';
import { importAchievements } from '../../src/modules/progress/achievement-import.js';
import { AdminSession } from '../../src/modules/admin/admin.models.js';
import { Achievement } from '../../src/modules/progress/progress.models.js';
import type { Role } from '../../src/modules/users/roles.js';
import { importExercises } from '../../src/modules/workouts/exercise-import.js';
import { Exercise } from '../../src/modules/workouts/exercise.model.js';
import { ADULT_DOB, testAdapters, testServicesEnv } from '../helpers/auth-fixtures.js';
import { buildTestApp, silentLogger } from '../helpers/fixtures.js';

interface Migration {
  up: (db: Db) => Promise<void>;
  down: (db: Db) => Promise<void>;
}
const loadMigration = async (file: string) =>
  (await import(path.resolve('migrations', file))) as Migration;
const MIGRATIONS = [
  '20261222000000-system-config-baseline.js',
  '20261223000000-auth-onboarding.js',
  '20261223100000-fitness-targets.js',
  '20261224000000-workouts.js',
  '20261226000000-nutrition.js',
  '20261230000000-progress.js',
  '20270102000000-cms.js',
];

const read = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8'));
const EXERCISES = read('content/exercises.json');
const FOODS = read('content/foods.json') as Record<string, unknown>[];
const RECIPES = read('content/recipes.json') as Record<string, unknown>[];
const ACHIEVEMENTS = read('content/achievements.json') as Record<string, unknown>[];

let replSet: MongoMemoryReplSet;
let db: Db;
let app: Express;
let services: Services;
let tokens: TokenService;
let revalidations: RevalidationRequest[];
let audits: ContentAuditEvent[];
const env = testServicesEnv();

async function importAll() {
  await importExercises(Exercise, EXERCISES, { reviewedBy: 'test' });
  await importNutrition({ foods: Food, recipes: Recipe }, FOODS, RECIPES, { reviewedBy: 'test' });
  await importAchievements(Achievement, ACHIEVEMENTS);
}

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  await connectMongo(
    {
      MONGODB_URI: replSet.getUri(),
      MONGODB_DB_NAME: 'nutrix_cms_test',
      MONGODB_MAX_POOL_SIZE: 5,
      NODE_ENV: 'test',
    },
    silentLogger,
    'nutrix-test',
  );
  db = mongoose.connection.db!;
  for (const file of MIGRATIONS) await (await loadMigration(file)).up(db);
  tokens = new TokenService({
    privateKeyPemBase64: env.JWT_PRIVATE_KEY,
    keyId: env.JWT_KEY_ID,
    previousPublicKeysJson: env.JWT_PREVIOUS_PUBLIC_KEYS,
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
    accessTokenTtlSec: env.ACCESS_TOKEN_TTL_SEC,
  });
}, 120_000);

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

beforeEach(async () => {
  for (const model of [Exercise, Food, Recipe, Achievement, ContentRevision, ContentVersion])
    await (model as unknown as mongoose.Model<object>).deleteMany({});
  await importAll();
  revalidations = [];
  audits = [];
  services = buildServices(
    env,
    silentLogger,
    testAdapters({
      webRevalidator: { notify: (r) => revalidations.push(r) },
      contentAudit: {
        record: (e) => {
          audits.push(e);
          return Promise.resolve();
        },
      },
    }),
  );
  app = buildTestApp({ services, env: { BODY_LIMIT: '200kb' } });
}, 120_000);

/** Bearer header for a staff member with a role (one account per name). */
async function as(name: string, role: Role) {
  // A real staff account (role changes apply to the same account) with an MFA-verified admin
  // session; the full TOTP sign-in is covered in admin.test.ts.
  const email = `${name}@example.com`;
  const { userId } = await services.admin.staff.createOrPromote(
    email,
    role === 'user' ? 'analyst' : role,
    ADULT_DOB,
  );
  const id = new mongoose.Types.ObjectId(userId);
  // Plain users can't be created as staff; demote to check they are refused.
  if (role === 'user')
    await mongoose.connection
      .collection('users')
      .updateOne({ _id: id }, { $set: { role: 'user' } });
  const sessionId = new mongoose.Types.ObjectId();
  const at = new Date();
  await AdminSession.create({
    sessionId,
    userId: id,
    amr: ['pwd', 'otp'],
    mfaAt: at,
    stepUpAt: null,
    lastActivityAt: at,
    absoluteExpiresAt: new Date(at.getTime() + 8 * 3600_000),
  });
  const { token } = await tokens.signAccessToken({
    userId,
    sessionId: sessionId.toHexString(),
    role,
  });
  return { Authorization: `Bearer ${token}`, userId };
}

describe('staff access', () => {
  it('rejects a staff token without an MFA-verified admin session', async () => {
    const { token } = await tokens.signAccessToken({
      userId: new mongoose.Types.ObjectId().toHexString(),
      sessionId: new mongoose.Types.ObjectId().toHexString(),
      role: 'admin',
    });
    const res = await request(app)
      .get(C)
      .set({ Authorization: `Bearer ${token}` });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('MFA_REQUIRED');
  });
});
const header = (a: { Authorization: string }) => ({ Authorization: a.Authorization });

const C = '/v1/admin/content';

async function startEdit(who: { Authorization: string }, type: string, key: string) {
  const res = await request(app).post(`${C}/${type}/${key}/draft`).set(header(who)).send({});
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { etag: string; data: Record<string, unknown>; revision: number };
}

function edit(
  who: { Authorization: string },
  type: string,
  key: string,
  etag: string,
  data: unknown,
) {
  return request(app)
    .patch(`${C}/${type}/${key}/draft`)
    .set(header(who))
    .set('If-Match', etag)
    .send({ data });
}

async function submit(who: { Authorization: string }, type: string, key: string, etag: string) {
  const res = await request(app)
    .post(`${C}/${type}/${key}/draft/submit`)
    .set(header(who))
    .set('If-Match', etag);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as { etag: string; validation: { safetyChanges: string[] } };
}

function publish(
  who: { Authorization: string },
  type: string,
  key: string,
  etag: string,
  reviewNote?: string,
) {
  return request(app)
    .post(`${C}/${type}/${key}/draft/publish`)
    .set(header(who))
    .set('If-Match', etag)
    .send(reviewNote ? { reviewNote } : {});
}

/** Edits an item (author), submits it and publishes it (a different reviewer). */
async function editAndPublish(
  type: string,
  key: string,
  change: (d: Record<string, unknown>) => void,
  note?: string,
) {
  const author = await as('author', 'content_manager');
  const reviewer = await as('reviewer', 'admin');
  const draft = await startEdit(author, type, key);
  const data = structuredClone(draft.data);
  change(data);
  const edited = await edit(author, type, key, draft.etag, data);
  expect(edited.status, JSON.stringify(edited.body)).toBe(200);
  expect(edited.body.validation.errors).toEqual([]);
  const submitted = await submit(author, type, key, edited.body.etag as string);
  const res = await publish(reviewer, type, key, submitted.etag, note);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as { revision: number; status: string };
}

describe('migration 20270102000000-cms', () => {
  it('model indexes match the migration exactly', async () => {
    for (const model of [ContentRevision, ContentVersion] as unknown as mongoose.Model<object>[]) {
      const diff = await model.diffIndexes();
      expect({ model: model.modelName, ...diff }).toEqual({
        model: model.modelName,
        toDrop: [],
        toCreate: [],
      });
    }
  });

  it('allows only one open revision per item and refuses to drop history', async () => {
    const base = {
      type: 'foods' as const,
      key: 'almonds',
      status: 'draft' as const,
      open: true,
      data: {},
      authorId: 'a',
      version: 1,
    };
    await ContentRevision.create({ ...base, revision: 1 });
    await expect(ContentRevision.create({ ...base, revision: 2 })).rejects.toThrow(/duplicate key/);
    await expect((await loadMigration('20270102000000-cms.js')).down(db)).rejects.toThrow(
      /content_revisions/,
    );
  });
});

describe('permissions', () => {
  it('needs staff with content:write to read, and content:publish to publish', async () => {
    const user = await as('someone', 'user');
    const analyst = await as('analyst', 'analyst');
    const author = await as('author', 'content_manager');
    await request(app).get(C).expect(401);
    // A plain user is refused and their admin session ended, so the next try must sign in again.
    await request(app).get(C).set(header(user)).expect(403);
    await request(app).get(`${C}/foods`).set(header(user)).expect(401);
    for (const who of [analyst]) {
      await request(app).get(C).set(header(who)).expect(403);
      await request(app).get(`${C}/foods`).set(header(who)).expect(403);
      await request(app).get(`${C}/foods/almonds`).set(header(who)).expect(403);
      await request(app).get(`${C}/queue`).set(header(who)).expect(403);
      await request(app).get(`${C}/legal`).set(header(who)).expect(403);
      await request(app).post(`${C}/foods/almonds/draft`).set(header(who)).send({}).expect(403);
    }
    await request(app).get(C).set(header(author)).expect(200);
    for (const action of ['draft/publish', 'draft/reject', 'retire', 'restore'])
      await request(app)
        .post(`${C}/foods/almonds/${action}`)
        .set(header(author))
        .send({ note: 'xxxx', comment: 'x' })
        .expect(403);
  });
});

describe('workflow', () => {
  it('drafts, submits, enforces four-eyes and publishes live', async () => {
    const author = await as('author', 'admin');
    const reviewer = await as('reviewer', 'admin');
    const draft = await startEdit(author, 'foods', 'almonds');
    expect(draft.data.slug).toBe('almonds');
    // One open revision per item.
    await request(app).post(`${C}/foods/almonds/draft`).set(header(reviewer)).send({}).expect(409);

    const data = { ...draft.data, aliases: ['badam', 'almond', 'badaam'] };
    await request(app)
      .patch(`${C}/foods/almonds/draft`)
      .set(header(author))
      .send({ data })
      .expect(428);
    await edit(author, 'foods', 'almonds', '"r1-v9"', data).expect(412);
    const edited = await edit(author, 'foods', 'almonds', draft.etag, data);
    expect(edited.status).toBe(200);
    expect(edited.headers.etag).not.toBe(draft.etag);
    // The old ETag no longer works.
    await edit(author, 'foods', 'almonds', draft.etag, data).expect(412);

    const submitted = await submit(author, 'foods', 'almonds', edited.body.etag as string);
    // In review: no edits until rejected or withdrawn.
    await edit(author, 'foods', 'almonds', submitted.etag, data).expect(409);
    // The author (an admin with content:publish) still can't publish their own revision.
    const own = await publish(author, 'foods', 'almonds', submitted.etag);
    expect(own.status).toBe(403);
    expect(own.body.detail).toMatch(/four-eyes/i);

    const queue = await request(app).get(`${C}/queue`).set(header(reviewer)).expect(200);
    expect(queue.body.items).toHaveLength(1);
    expect(queue.body.items[0]).toMatchObject({ key: 'almonds', reviewable: true });

    const published = await publish(reviewer, 'foods', 'almonds', submitted.etag);
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body.status).toBe('published');

    const live = await Food.findOne({ slug: 'almonds' }).lean();
    expect(live!.aliases).toContain('badaam');
    expect(live!.cms).toMatchObject({ source: 'cms', revision: 1, updatedBy: reviewer.userId });

    const item = await request(app).get(`${C}/foods/almonds`).set(header(author)).expect(200);
    expect(item.body.draft).toBeNull();
    expect(item.body.live).toMatchObject({ source: 'cms', revision: 1, status: 'published' });
    expect(item.body.history[0]).toMatchObject({ revision: 1, status: 'published' });

    // Revalidation, content version and audit trail.
    expect(revalidations).toHaveLength(1);
    expect(revalidations[0]).toMatchObject({ type: 'foods', keys: ['almonds'], version: 1 });
    expect(revalidations[0]!.paths).toContain('/foods/almonds');
    expect(audits.map((a) => a.action)).toEqual([
      'content.draft_created',
      'content.draft_edited',
      'content.submitted',
      'content.published',
    ]);
    const overview = await request(app).get(C).set(header(author)).expect(200);
    expect(overview.body.types.find((t: { type: string }) => t.type === 'foods')).toMatchObject({
      version: 1,
      drafts: 0,
      inReview: 0,
    });

    // The next edit starts from revision 1 and supersedes it on publish.
    await editAndPublish('foods', 'almonds', (d) => {
      d.aliases = ['badam'];
    });
    const revisions = await ContentRevision.find({ key: 'almonds' }).sort({ revision: 1 }).lean();
    expect(revisions.map((r) => [r.revision, r.status, r.baseRevision])).toEqual(
      [
        [1, 'published', 0],
        [2, 'published', 1],
      ].map(([n, s, b]) => [n, n === 1 ? 'superseded' : s, b]),
    );
  });

  it('rejects with a comment, lets the author fix it, and supports withdrawal', async () => {
    const author = await as('author', 'content_manager');
    const reviewer = await as('reviewer', 'admin');
    const draft = await startEdit(author, 'achievements', 'first_workout');
    const submitted = await submit(author, 'achievements', 'first_workout', draft.etag);
    const rejected = await request(app)
      .post(`${C}/achievements/first_workout/draft/reject`)
      .set(header(reviewer))
      .set('If-Match', submitted.etag)
      .send({ comment: 'Hindi title needs a review.' })
      .expect(200);
    expect(rejected.body.status).toBe('rejected');
    expect(rejected.body.events.at(-1)).toMatchObject({
      action: 'rejected',
      note: 'Hindi title needs a review.',
    });
    // Comments don't change the ETag.
    await request(app)
      .post(`${C}/achievements/first_workout/draft/comments`)
      .set(header(author))
      .send({ text: 'Fixing it now.' })
      .expect(200);
    const data = { ...draft.data, title: { en: 'First workout', hi: 'पहली कसरत' } };
    const fixed = await edit(author, 'achievements', 'first_workout', rejected.body.etag, data);
    expect(fixed.status).toBe(200);
    expect(fixed.body.status).toBe('draft');

    // Another content manager can't withdraw it; the author can.
    const other = await as('other', 'content_manager');
    await request(app)
      .delete(`${C}/achievements/first_workout/draft`)
      .set(header(other))
      .expect(403);
    const withdrawn = await request(app)
      .delete(`${C}/achievements/first_workout/draft`)
      .set(header(author))
      .expect(200);
    expect(withdrawn.body.status).toBe('withdrawn');
    const live = await Achievement.findOne({ code: 'first_workout' }).lean();
    expect(live!.title.hi).toBe('पहला वर्कआउट');
    expect(revalidations).toEqual([]);
  });

  it('creates new items, rejects duplicate keys and keeps keys immutable', async () => {
    const author = await as('author', 'content_manager');
    const badge = {
      code: 'water_week',
      category: 'hydration',
      metric: 'water_streak_longest',
      threshold: 14,
      icon: 'droplet',
      title: { en: 'Two weeks hydrated', hi: 'दो हफ़्ते भरपूर पानी' },
      description: {
        en: 'Reached your water target on 14 days.',
        hi: '14 दिन पानी का लक्ष्य पूरा किया।',
      },
    };
    const created = await request(app)
      .post(`${C}/achievements`)
      .set(header(author))
      .send({ data: badge });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({ key: 'water_week', baseRevision: null, revision: 1 });
    await request(app)
      .post(`${C}/achievements`)
      .set(header(author))
      .send({ data: { ...ACHIEVEMENTS[0] } })
      .expect(409);
    const renamed = await edit(author, 'achievements', 'water_week', created.body.etag, {
      ...badge,
      code: 'other_code',
    });
    expect(renamed.body.validation.errors).toContain('code: cannot change (water_week)');

    const reviewer = await as('reviewer', 'admin');
    const submitted = await submit(
      author,
      'achievements',
      'water_week',
      renamed.body.etag as string,
    ).catch(() => null);
    // Submitting with validation errors is refused.
    expect(submitted).toBeNull();
    const fixed = await edit(author, 'achievements', 'water_week', renamed.body.etag, badge);
    const ok = await submit(author, 'achievements', 'water_week', fixed.body.etag as string);
    await publish(reviewer, 'achievements', 'water_week', ok.etag).expect(200);
    const live = await Achievement.findOne({ code: 'water_week' }).lean();
    expect(live).toMatchObject({ active: true, order: ACHIEVEMENTS.length });
  });
});

describe('validation', () => {
  it('reuses the content checks for every type', async () => {
    const author = await as('author', 'content_manager');

    const food = await startEdit(author, 'foods', 'quinoa');
    const per100g = { ...(food.data.per100g as Record<string, number>), kcal: 900 };
    const badFood = await edit(author, 'foods', 'quinoa', food.etag, { ...food.data, per100g });
    expect(badFood.body.validation.errors.join('\n')).toMatch(/inconsistent with macros/);
    const refused = await request(app)
      .post(`${C}/foods/quinoa/draft/submit`)
      .set(header(author))
      .set('If-Match', badFood.body.etag as string);
    expect(refused.status).toBe(400);
    expect(refused.body.code).toBe('VALIDATION_FAILED');

    const recipeSlug = String(RECIPES[0]!.slug);
    const recipe = await startEdit(author, 'recipes', recipeSlug);
    const ingredients = [
      ...(recipe.data.ingredients as object[]),
      { food: 'unicorn-meat', grams: 10 },
    ];
    const badRecipe = await edit(author, 'recipes', recipeSlug, recipe.etag, {
      ...recipe.data,
      ingredients,
    });
    expect(badRecipe.body.validation.errors.join('\n')).toMatch(/unknown ingredients unicorn-meat/);

    const exercise = await startEdit(author, 'exercises', 'sit-to-stand');
    const badExercise = await edit(author, 'exercises', 'sit-to-stand', exercise.etag, {
      ...exercise.data,
      alternatives: ['no-such-move'],
      media: { imageUrls: ['http://example.com/a.jpg'], license: 'none' },
    });
    const errs = badExercise.body.validation.errors.join('\n');
    expect(errs).toMatch(/https/);
    expect(errs).toMatch(/licence/);

    const badge = await startEdit(author, 'achievements', 'first_workout');
    const badBadge = await edit(author, 'achievements', 'first_workout', badge.etag, {
      ...badge.data,
      metric: 'not_a_metric',
    });
    expect(badBadge.body.validation.errors.length).toBeGreaterThan(0);
  });

  it('derives recipe flags and needs a review note for safety-relevant changes', async () => {
    const author = await as('author', 'content_manager');
    const reviewer = await as('reviewer', 'admin');
    const users = RECIPES.filter((r) =>
      (r.ingredients as { food: string }[]).some((i) => i.food === 'lobia'),
    ).map((r) => String(r.slug));
    expect(users.length).toBeGreaterThan(0);

    const draft = await startEdit(author, 'foods', 'lobia');
    const allergens = [...(draft.data.allergens as string[]), 'peanut'];
    const edited = await edit(author, 'foods', 'lobia', draft.etag, { ...draft.data, allergens });
    expect(edited.body.validation.warnings.join('\n')).toMatch(/will be recomputed/);
    const submitted = await submit(author, 'foods', 'lobia', edited.body.etag as string);
    expect(submitted.validation.safetyChanges).toEqual(
      expect.arrayContaining(['allergens', `recipe ${users[0]}: allergens`]),
    );
    const noNote = await publish(reviewer, 'foods', 'lobia', submitted.etag);
    expect(noNote.status).toBe(400);
    expect(JSON.stringify(noNote.body)).toMatch(/review note/);
    await publish(
      reviewer,
      'foods',
      'lobia',
      submitted.etag,
      'Checked the label: processed with peanuts.',
    ).expect(200);

    // Recipes made with it now carry the allergen (computed, never typed).
    const recipe = await Recipe.findOne({ slug: users[0] }).lean();
    expect(recipe!.allergens).toContain('peanut');
    const pub = await request(app).get(`/v1/public/recipes/${users[0]}`).expect(200);
    expect(pub.body.allergens).toContain('peanut');
    expect(revalidations[0]!.paths).toContain(`/recipes/${users[0]}`);

    // Recipe drafts show the derived values.
    const r = await startEdit(author, 'recipes', users[0]!);
    const shown = await edit(author, 'recipes', users[0]!, r.etag, r.data);
    expect(shown.body.derived).toMatchObject({ allergens: expect.arrayContaining(['peanut']) });
  });

  it('changes public responses after publish', async () => {
    const before = await request(app).get('/v1/public/foods/almonds').expect(200);
    await editAndPublish('foods', 'almonds', (d) => {
      d.aliases = ['badam', 'almond', 'mamra'];
    });
    const after = await request(app).get('/v1/public/foods/almonds').expect(200);
    expect(after.body.aliases).toContain('mamra');
    expect(after.headers.etag).not.toBe(before.headers.etag);

    await editAndPublish('exercises', 'sit-to-stand', (d) => {
      (d.name as { en: string }).en = 'Sit to stand (chair squat)';
    });
    const ex = await request(app).get('/v1/public/exercises/sit-to-stand').expect(200);
    expect(JSON.stringify(ex.body)).toMatch(/chair squat/);
  });
});

describe('retire, restore and diff', () => {
  it('retires and restores with notes, and blocks retiring foods recipes use', async () => {
    const reviewer = await as('reviewer', 'admin');
    await request(app)
      .post(`${C}/foods/lobia/retire`)
      .set(header(reviewer))
      .send({ note: 'testing' })
      .expect(409);
    await request(app).post(`${C}/foods/quinoa/retire`).set(header(reviewer)).send({}).expect(400);
    const retired = await request(app)
      .post(`${C}/foods/quinoa/retire`)
      .set(header(reviewer))
      .send({ note: 'Duplicate of quinoa-cooked.' })
      .expect(200);
    expect(retired.body.live.status).toBe('retired');
    await request(app).get('/v1/public/foods/quinoa').expect(404);
    await request(app)
      .post(`${C}/foods/quinoa/retire`)
      .set(header(reviewer))
      .send({ note: 'again' })
      .expect(409);

    const list = await request(app)
      .get(`${C}/foods?status=retired`)
      .set(header(reviewer))
      .expect(200);
    expect(list.body.items.map((i: { key: string }) => i.key)).toEqual(['quinoa']);

    // The import doesn't bring it back while the CMS owns it.
    const report = await importNutrition({ foods: Food, recipes: Recipe }, FOODS, RECIPES);
    expect(report.foods.conflicts).toEqual(['quinoa']);
    expect((await Food.findOne({ slug: 'quinoa' }).lean())!.deletedAt).toBeDefined();

    await request(app)
      .post(`${C}/foods/quinoa/restore`)
      .set(header(reviewer))
      .send({ note: 'Kept after all.' })
      .expect(200);
    await request(app).get('/v1/public/foods/quinoa').expect(200);
    expect(audits.map((a) => a.action)).toEqual(['content.retired', 'content.restored']);
  });

  it('diffs live against the draft and between revisions', async () => {
    const author = await as('author', 'content_manager');
    const draft = await startEdit(author, 'foods', 'almonds');
    await edit(author, 'foods', 'almonds', draft.etag, { ...draft.data, costTier: 2 });
    const diff = await request(app).get(`${C}/foods/almonds/diff`).set(header(author)).expect(200);
    expect(diff.body.changes).toEqual([{ path: 'costTier', op: 'changed', from: 3, to: 2 }]);
    const rev = await request(app)
      .get(`${C}/foods/almonds/diff?from=live&to=1`)
      .set(header(author))
      .expect(200);
    expect(rev.body.changes).toHaveLength(1);
    await request(app).get(`${C}/foods/almonds/revisions/9`).set(header(author)).expect(404);
  });
});

describe('import and export', () => {
  it('skips CMS-owned items until they are exported, then hands them back', async () => {
    await editAndPublish('foods', 'almonds', (d) => {
      d.aliases = ['badam', 'almond', 'mamra'];
    });
    await editAndPublish('recipes', String(RECIPES[0]!.slug), (d) => {
      d.prepMinutes = 33;
    });

    // The unchanged files conflict with the CMS edits; the CMS values stay live.
    const report = await importNutrition({ foods: Food, recipes: Recipe }, FOODS, RECIPES);
    expect(report.foods.conflicts).toEqual(['almonds']);
    expect(report.recipes.conflicts).toEqual([RECIPES[0]!.slug]);
    expect((await Food.findOne({ slug: 'almonds' }).lean())!.aliases).toContain('mamra');

    // Export: merge the CMS data into the file entries.
    const adapters = buildAdapters({
      exercises: Exercise,
      foods: Food,
      recipes: Recipe,
      achievements: Achievement,
    });
    const foodUpdates = await cmsUpdates(
      Food as unknown as mongoose.Model<object>,
      'foods',
      adapters.foods,
      ContentRevision,
    );
    const recipeUpdates = await cmsUpdates(
      Recipe as unknown as mongoose.Model<object>,
      'recipes',
      adapters.recipes,
      ContentRevision,
    );
    const foods = mergeEntries(FOODS, 'slug', foodUpdates);
    const recipes = mergeEntries(RECIPES, 'slug', recipeUpdates);
    expect(foods.replaced).toEqual(['almonds']);
    expect(recipes.replaced).toEqual([RECIPES[0]!.slug]);
    expect(foods.entries).toHaveLength(FOODS.length);

    // With the exported files, the import agrees and owns the items again.
    const again = await importNutrition(
      { foods: Food, recipes: Recipe },
      foods.entries,
      recipes.entries,
    );
    expect(again.foods.conflicts).toEqual([]);
    expect(again.recipes.conflicts).toEqual([]);
    expect((await Food.findOne({ slug: 'almonds' }).lean())!.cms?.source).toBe('import');
  });

  it('computes file recipes with the CMS version of a food', async () => {
    await editAndPublish(
      'foods',
      'lobia',
      (d) => {
        d.allergens = [...(d.allergens as string[]), 'peanut'];
      },
      'Checked.',
    );
    const slug = String(
      RECIPES.find((r) => (r.ingredients as { food: string }[]).some((i) => i.food === 'lobia'))!
        .slug,
    );
    // Re-importing the (unchanged) recipe file keeps the CMS food's allergen in the recipe.
    await importNutrition({ foods: Food, recipes: Recipe }, FOODS, RECIPES);
    expect((await Recipe.findOne({ slug }).lean())!.allergens).toContain('peanut');
  });

  it('protects CMS-owned exercises and badges in their importers', async () => {
    await editAndPublish('exercises', 'sit-to-stand', (d) => {
      d.aliases = ['chair squat'];
    });
    const ex = await importExercises(Exercise, EXERCISES);
    expect(ex.conflicts).toEqual(['sit-to-stand']);
    await editAndPublish('achievements', 'first_workout', (d) => {
      (d.title as { en: string }).en = 'Your first workout';
    });
    const badges = await importAchievements(Achievement, ACHIEVEMENTS);
    expect(badges.conflicts).toEqual(['first_workout']);
    expect((await Achievement.findOne({ code: 'first_workout' }).lean())!.title.en).toBe(
      'Your first workout',
    );
  });
});

describe('legal documents', () => {
  it('lists versions read-only', async () => {
    const author = await as('author', 'content_manager');
    const res = await request(app).get(`${C}/legal`).set(header(author)).expect(200);
    expect(res.body.documents.map((d: { doc: string }) => d.doc)).toEqual([
      'privacy-notice',
      'terms',
      'health-disclaimer',
    ]);
    const doc = await request(app).get(`${C}/legal/terms`).set(header(author)).expect(200);
    expect(doc.body).toMatchObject({ doc: 'terms', format: 'markdown' });
  });
});
