/**
 * Times each endpoint of the mixed profile one at a time, with no concurrency, to find the slow
 * ones. Usage: k6 run load/probe.js [-e N=10]
 */
import http from 'k6/http';
import { Trend } from 'k6/metrics';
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

const N = Number(__ENV.N || 10);
const RUN = __ENV.RUN || `probe${Date.now()}`;

export const options = { vus: 1, iterations: 1, setupTimeout: '5m' };

const NAMES = [
  'dashboard',
  'meal_plan',
  'workout_plan',
  'progress_summary',
  'entitlement',
  'unread',
  'public_food',
  'public_exercise',
  'nutrition_sync',
  'workout_sync',
  'progress_sync',
  'refresh',
  'login',
];
const trends = Object.fromEntries(NAMES.map((n) => [n, new Trend(`probe_${n}`, true)]));
// With MARK=1, prints each call's time window so database profiler entries can be matched to it.
const time = (name, fn) => {
  const start = Date.now();
  const res = fn();
  if (__ENV.MARK) console.log(`MARK ${name} ${start} ${Date.now()}`);
  trends[name].add(res.timings.duration);
  return res;
};

export default function () {
  const consents = currentConsents();
  const user = createUser(1, RUN, consents);
  user.ip = ipFor(999);
  const food = http.get(`${BASE}/v1/public/foods/wheat-flour-whole`).json('id');
  const exercise = http.get(`${BASE}/v1/public/exercises/goblet-squat`).json('id');
  for (let i = 0; i < N; i++) {
    time('dashboard', () => get(user, '/v1/dashboard/today'));
    time('meal_plan', () => get(user, '/v1/meal-plans/current'));
    time('workout_plan', () => get(user, '/v1/workout-plans/active'));
    time('progress_summary', () => get(user, '/v1/progress/summary?range=week'));
    time('entitlement', () => get(user, '/v1/billing/entitlement'));
    time('unread', () => get(user, '/v1/notifications/unread-count'));
    time('public_food', () => get({ ip: user.ip }, '/v1/public/foods/wheat-flour-whole'));
    time('public_exercise', () => get({ ip: user.ip }, '/v1/public/exercises/goblet-squat'));
    time('nutrition_sync', () => nutritionSync(user, food));
    time('workout_sync', () => workoutSync(user, exercise));
    time('progress_sync', () => progressSync(user));
    time('refresh', () => refresh(user));
    time('login', () => login(user));
  }
}
