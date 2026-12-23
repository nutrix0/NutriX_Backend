/**
 * Dependency-failure probe: one user calls the core endpoints once a second and logs every
 * status and duration, while a dependency is stopped and started from outside (see
 * docs/resilience.md). Usage: k6 run load/chaos.js -e DURATION=90s
 */
import http from 'k6/http';
import { sleep } from 'k6';
import {
  BASE,
  createUser,
  currentConsents,
  get,
  ipFor,
  login,
  nutritionSync,
  refresh,
  runOffset,
} from './lib.js';

const RUN = __ENV.RUN || `chaos${Date.now()}`;
export const options = {
  scenarios: {
    probe: { executor: 'constant-vus', vus: 1, duration: __ENV.DURATION || '90s' },
  },
  setupTimeout: '2m',
};

export function setup() {
  const user = createUser(1, RUN, currentConsents());
  const food = http.get(`${BASE}/v1/public/foods/wheat-flour-whole`).json('id');
  return { user, food };
}

let me = null;
const log = (name, res) =>
  console.log(`CHAOS ${Date.now()} ${name} ${res.status} ${Math.round(res.timings.duration)}`);

export default function (data) {
  me ??= { ...data.user };
  const anon = { ip: ipFor(runOffset(RUN) + 500 + (__ITER % 50)) };
  log('healthz', http.get(`${BASE}/healthz`, { timeout: '20s' }));
  log('readyz', http.get(`${BASE}/readyz`, { timeout: '20s' }));
  log('public_food', get(anon, '/v1/public/foods/wheat-flour-whole'));
  log('dashboard', get(me, '/v1/dashboard/today'));
  log('nutrition_sync', nutritionSync(me, data.food));
  if (__ITER % 5 === 0) log('refresh', refresh(me));
  if (__ITER % 5 === 2) log('login', login(me));
  sleep(1);
}
