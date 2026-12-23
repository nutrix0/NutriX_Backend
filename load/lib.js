// Shared helpers for the k6 scenarios. Run only against the isolated stack (scripts/test-stack.sh),
// never against Atlas, staging with real users, or production.
import http from 'k6/http';
import { check, fail } from 'k6';

export const BASE = __ENV.BASE_URL || 'http://127.0.0.1:4100';
const PASSWORD = 'load-test password 2027';

if (
  !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(BASE) &&
  __ENV.I_KNOW_THIS_IS_NOT_PROD !== '1'
) {
  fail(`Refusing to load-test ${BASE}: only the local isolated stack is allowed.`);
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** A ULID-shaped id (time + randomness), as the apps generate for offline records. */
export function ulid() {
  let t = Date.now();
  let time = '';
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  let rand = '';
  for (let i = 0; i < 16; i++) rand += CROCKFORD[Math.floor(Math.random() * 32)];
  return time + rand;
}

/**
 * Each virtual user has its own client IP, as real phones do behind Cloudflare. The stack's nginx
 * appends its peer to X-Forwarded-For and the API trusts two hops (TRUST_PROXY=2), so it reads
 * this address as the client, as it would behind Cloudflare and a platform load balancer.
 */
export function ipFor(n) {
  return `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;
}

/** A per-run IP block, so repeated runs don't share sign-up limits (10 per IP per hour). */
export function runOffset(run) {
  let h = 0;
  for (let i = 0; i < run.length; i++) h = (h * 31 + run.charCodeAt(i)) >>> 0;
  return (h % 1000) * 16_000;
}

export function headers(user, extra = {}) {
  const h = { 'Content-Type': 'application/json', 'X-Forwarded-For': user.ip, ...extra };
  if (user.accessToken) h.Authorization = `Bearer ${user.accessToken}`;
  return h;
}

const STEPS = {
  basics: { displayName: 'Load', sexForCalc: 'female' },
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

/** Registers and fully onboards one user (this also builds the first workout and meal plan). */
export function currentConsents() {
  const legal = (doc) => http.get(`${BASE}/v1/legal/${doc}`).json('version');
  return { termsVersion: legal('terms'), privacyNoticeVersion: legal('privacy-notice') };
}

export function createUser(n, run, consents) {
  const user = { ip: ipFor(runOffset(run) + n), email: `load.${run}.${n}@example.com` };
  const res = http.post(
    `${BASE}/v1/auth/register`,
    JSON.stringify({
      email: user.email,
      password: PASSWORD,
      dob: '1995-08-15',
      timezone: 'Asia/Kolkata',
      consents,
    }),
    { headers: headers(user) },
  );
  if (res.status !== 201) fail(`register ${n}: ${res.status} ${res.body}`);
  user.accessToken = res.json('accessToken');
  user.refreshToken = res.json('refreshToken');
  for (const [step, data] of Object.entries(STEPS)) {
    const r = http.patch(`${BASE}/v1/onboarding/steps/${step}`, JSON.stringify(data), {
      headers: headers(user),
    });
    if (r.status !== 200) fail(`onboarding ${step} ${n}: ${r.status} ${r.body}`);
  }
  const done = http.post(`${BASE}/v1/onboarding/complete`, '{}', { headers: headers(user) });
  if (done.status !== 200) fail(`onboarding complete ${n}: ${done.status} ${done.body}`);
  return user;
}

export function login(user) {
  const res = http.post(
    `${BASE}/v1/auth/login`,
    JSON.stringify({ email: user.email, password: PASSWORD }),
    {
      headers: headers({ ip: user.ip }),
      tags: { name: 'POST /auth/login' },
    },
  );
  check(res, { 'login 200': (r) => r.status === 200 });
  if (res.status === 200) {
    user.accessToken = res.json('accessToken');
    user.refreshToken = res.json('refreshToken');
  }
  return res;
}

export function refresh(user) {
  const res = http.post(
    `${BASE}/v1/auth/refresh`,
    JSON.stringify({ refreshToken: user.refreshToken }),
    {
      headers: headers({ ip: user.ip }),
      tags: { name: 'POST /auth/refresh' },
    },
  );
  check(res, { 'refresh 200': (r) => r.status === 200 });
  if (res.status === 200) {
    user.accessToken = res.json('accessToken');
    user.refreshToken = res.json('refreshToken');
  }
  return res;
}

const todayIst = () => new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);

export function nutritionSync(user, foodId) {
  const now = new Date().toISOString();
  const body = {
    foodEntries: [
      {
        clientId: ulid(),
        localDate: todayIst(),
        slot: 'lunch',
        kind: 'food',
        itemId: foodId,
        servingKey: '100g',
        quantity: 1 + Math.floor(Math.random() * 2),
        source: 'search',
        loggedAt: now,
        clientUpdatedAt: now,
      },
    ],
    waterEntries: [{ clientId: ulid(), ml: 250, loggedAt: now, clientUpdatedAt: now }],
  };
  return http.post(`${BASE}/v1/nutrition/sync`, JSON.stringify(body), {
    headers: headers(user, { 'Idempotency-Key': ulid() }),
    tags: { name: 'POST /nutrition/sync' },
  });
}

export function workoutSync(user, exerciseId) {
  const started = new Date(Date.now() - 2 * 3_600_000);
  const ended = new Date(started.getTime() + 40 * 60_000).toISOString();
  const body = {
    sessions: [
      {
        clientId: ulid(),
        startedAt: started.toISOString(),
        endedAt: ended,
        status: 'completed',
        exercises: [
          {
            exerciseId,
            sets: [
              { clientSetId: 's0', setType: 'working', weightKg: 12, reps: 10 },
              { clientSetId: 's1', setType: 'working', weightKg: 12, reps: 9 },
            ],
          },
        ],
        clientUpdatedAt: ended,
      },
    ],
  };
  return http.post(`${BASE}/v1/workout-sessions/sync`, JSON.stringify(body), {
    headers: headers(user, { 'Idempotency-Key': ulid() }),
    tags: { name: 'POST /workout-sessions/sync' },
  });
}

export function progressSync(user) {
  const now = new Date().toISOString();
  const body = {
    bodyMetrics: [
      {
        clientId: ulid(),
        measuredAt: now,
        weightKg: 60 + Math.random() * 10,
        source: 'manual',
        clientUpdatedAt: now,
      },
    ],
  };
  return http.post(`${BASE}/v1/progress/sync`, JSON.stringify(body), {
    headers: headers(user, { 'Idempotency-Key': ulid() }),
    tags: { name: 'POST /progress/sync' },
  });
}

export const get = (user, path, name) =>
  http.get(`${BASE}${path}`, {
    headers: headers(user),
    tags: { name: name || `GET ${path.split('?')[0]}` },
  });
