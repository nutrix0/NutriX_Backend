import type { AiCounterStore } from './counters.js';
import { expiryFor, windowOf } from './windows.js';

/**
 * Global daily spend circuit breaker. Every call's cost is added to a per-UTC-day counter; once
 * it reaches the budget, no further AI calls are made until midnight UTC. Calls already in
 * flight can overshoot by at most their own cost.
 */
export class AiBudget {
  constructor(
    private readonly deps: {
      store: AiCounterStore;
      prefix: string;
      dailyBudgetUsd: number;
      now?: () => Date;
    },
  ) {}

  private window() {
    const w = windowOf('day', this.deps.now?.() ?? new Date());
    return { ...w, counter: `${this.deps.prefix}:ai:spend:${w.key}` };
  }

  get dailyBudgetMicroUsd(): number {
    return Math.round(this.deps.dailyBudgetUsd * 1_000_000);
  }

  async spentTodayMicroUsd(): Promise<number> {
    const [spent] = await this.deps.store.get([this.window().counter]);
    return spent ?? 0;
  }

  async exhausted(): Promise<boolean> {
    return (await this.spentTodayMicroUsd()) >= this.dailyBudgetMicroUsd;
  }

  async add(microUsd: number): Promise<void> {
    if (microUsd <= 0) return;
    const w = this.window();
    await this.deps.store.add([{ key: w.counter, expireAt: expiryFor(w) }], microUsd);
  }

  resetAt(): Date {
    return this.window().resetAt;
  }
}
