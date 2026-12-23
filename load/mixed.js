// Mixed, realistic traffic for the API (see docs/performance.md for the assumptions).
//
//   docker run --rm --network host -v "$PWD/load:/load" grafana/k6 run /load/mixed.js \
//     -e RATE=150 -e DURATION=5m -e USERS=300
//
// RATE is requests (iterations) per second; every iteration is one API call picked by weight.
import { check, sleep } from 'k6';
import exec from 'k6/execution';
import http from 'k6/http';
import {
  BASE,
  createUser,
  currentConsents,
  get,
  ipFor,
  login,
  nutritionSync,
  progressSync,
  refresh,
  workoutSync,
} from './lib.js';

const RATE = Number(__ENV.RATE || 150);
const USERS = Number(__ENV.USERS || 300);
const RUN = __ENV.RUN || String(Date.now());

export const options = {
  setupTimeout: '20m',
  scenarios: {
    mixed: {
      executor: 'ramping-arrival-rate',
      startRate: Math.max(1, Math.round(RATE / 5)),
      timeUnit: '1s',
      preAllocatedVUs: Math.min(USERS, Math.max(50, RATE)),
      // One user per VU: refresh tokens rotate, and sharing one between VUs would look like reuse.
      maxVUs: USERS,
      stages: [
        { target: RATE, duration: __ENV.RAMP || '1m' },
        { target: RATE, duration: __ENV.DURATION || '5m' },
      ],
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    'http_req_duration{kind:read}': ['p(95)<300'],
    'http_req_duration{kind:write}': ['p(95)<600'],
  },
  summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'p(99)', 'max'],
};

export function setup() {
  const sitemap = http.get(`${BASE}/v1/public/sitemap`).json();
  const foods = sitemap.foods.map((f) => f.slug);
  const exercises = sitemap.exercises.map((e) => e.slug);
  const recipes = sitemap.recipes.map((r) => r.slug);
  const food = http.get(`${BASE}/v1/public/foods/wheat-flour-whole`).json('id');
  const exercise = http.get(`${BASE}/v1/public/exercises/goblet-squat`).json('id');
  const consents = currentConsents();
  const users = [];
  for (let i = 0; i < USERS; i++) users.push(createUser(i + 1, RUN, consents));
  return { users, foods, exercises, recipes, food, exercise };
}

let me = null;
const pick = (list) => list[Math.floor(Math.random() * list.length)];

// [weight, kind, action]. Reads dominate; writes are offline syncs as the apps batch them.
const ACTIONS = [
  [30, 'read', (u) => get(u, '/v1/dashboard/today')],
  [8, 'read', (u) => get(u, '/v1/meal-plans/current')],
  [6, 'read', (u) => get(u, '/v1/workout-plans/active')],
  [6, 'read', (u) => get(u, '/v1/progress/summary?range=week', 'GET /progress/summary')],
  [
    4,
    'read',
    (u) =>
      get(
        u,
        '/v1/nutrition/day?date=' + new Date(Date.now() + 19_800_000).toISOString().slice(0, 10),
        'GET /nutrition/day',
      ),
  ],
  [3, 'read', (u) => get(u, '/v1/billing/entitlement')],
  [3, 'read', (u) => get(u, '/v1/notifications/unread-count')],
  [
    10,
    'read',
    (u, d) => get({ ip: u.ip }, `/v1/public/foods/${pick(d.foods)}`, 'GET /public/foods/:slug'),
  ],
  [
    5,
    'read',
    (u, d) =>
      get({ ip: u.ip }, `/v1/public/exercises/${pick(d.exercises)}`, 'GET /public/exercises/:slug'),
  ],
  [
    2,
    'read',
    (u, d) =>
      get({ ip: u.ip }, `/v1/public/recipes/${pick(d.recipes)}`, 'GET /public/recipes/:slug'),
  ],
  [9, 'write', (u, d) => nutritionSync(u, d.food)],
  [4, 'write', (u, d) => workoutSync(u, d.exercise)],
  [4, 'write', (u) => progressSync(u)],
  [4, 'write', (u) => refresh(u)],
  [2, 'write', (u) => login(u)],
];
const TOTAL = ACTIONS.reduce((s, a) => s + a[0], 0);

export default function (data) {
  if (!me) {
    const base = data.users[(exec.vu.idInTest - 1) % data.users.length];
    me = { ...base, ip: ipFor(exec.vu.idInTest + 100_000) };
  }
  let r = Math.random() * TOTAL;
  let action = ACTIONS[0];
  for (const a of ACTIONS) {
    r -= a[0];
    if (r <= 0) {
      action = a;
      break;
    }
  }
  exec.vu.tags.kind = action[1];
  const res = action[2](me, data);
  check(res, { 'status 2xx': (x) => x.status >= 200 && x.status < 300 });
  if (res.status === 401) login(me);
  sleep(0);
}
