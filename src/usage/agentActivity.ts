import type { PortableProvider, PortableUsageEvent } from "../portable/types";
import { lacksStoredPrice, reconcileStoredCost } from "../pricing/stored-cost";
import type { NotificationRules } from "../config/settings";

const minute = 60_000;
const horizon = 30 * minute;
type ActivityRules = Pick<NotificationRules, "burnRateSpike" | "cacheHitDrop">;

function sample() {
  return { tokens: 0, prompt: 0, hits: 0, count: 0, first: Infinity, last: -Infinity };
}

function session(event: PortableUsageEvent) {
  return {
    provider: event.provider, model: event.model, project: event.projectName,
    projectId: event.projectId,
    first: Infinity, last: -Infinity, tokens: 0, costUSD: 0, partialPricing: false,
    costs: new Map<string, number>(),
    current: sample(), prior: sample(),
  };
}

export interface AgentActivity {
  provider: PortableProvider;
  project: string;
  session: number;
  model: string;
  first: number;
  last: number;
  tokens: number;
  tokensPerMinute: number;
  costUSD: number;
  modelCosts: { model: string; costUSD: number }[];
  partialPricing: boolean;
  burnFactor: number | null;
  cacheDrop: { before: number; after: number } | null;
}

/** One rolling snapshot shared by the dashboard and opt-in background alerts.
 * Only ingestion changes the underlying events. Recompute ages on every read. */
export class AgentMonitor {
  private cached?: Promise<PortableUsageEvent[]>;
  private readonly numbers = new Map<string, number>();
  private nextNumber = 1;

  constructor(private readonly read: (range: { since: string }) => Promise<PortableUsageEvent[]>) {}

  invalidate(): void {
    this.cached = undefined;
  }

  async snapshot(now: number, rules: ActivityRules, label: (name?: string, id?: string) => string): Promise<AgentActivity[]> {
    this.cached ??= this.read({ since: new Date(now - horizon).toISOString() });
    const pending = this.cached;
    const events = await pending.catch(error => {
      if (this.cached === pending) this.invalidate();
      throw error;
    });
    const groups = new Map<string, ReturnType<typeof session>>();
    for (const event of events) {
      const age = now - Date.parse(event.occurredAt);
      if (event.synthetic || event.source === "legacy-reconciliation" || !(age >= 0 && age < horizon)) continue;
      const prompt = event.inputTokens + event.cacheCreationTokens + event.cacheReadTokens;
      const tokens = prompt + event.outputTokens;
      if (!tokens) continue;
      const key = event.provider + ":" + event.sessionKey + (event.projectId ? ":" + event.projectId : "");
      const group = groups.get(key) ?? session(event);
      groups.set(key, group);
      const time = now - age;
      group.first = Math.min(group.first, time);
      if (time >= group.last) {
        group.last = time;
        group.project = event.projectName;
        group.model = event.model;
      }
      group.tokens += tokens;
      const cost = reconcileStoredCost(event).costUSD;
      group.costUSD += cost;
      if (cost > 0) group.costs.set(event.model, (group.costs.get(event.model) ?? 0) + cost);
      group.partialPricing ||= lacksStoredPrice(event);
      if (age >= 20 * minute) continue;
      const window = age < 5 * minute ? group.current : group.prior;
      window.tokens += tokens;
      window.prompt += prompt;
      window.hits += event.cacheReadTokens;
      window.count++;
      window.first = Math.min(window.first, time);
      window.last = Math.max(window.last, time);
    }

    for (const key of this.numbers.keys()) if (!groups.has(key)) this.numbers.delete(key);
    return Array.from(groups, ([key, group]) => {
      if (!this.numbers.has(key)) this.numbers.set(key, this.nextNumber++);
      const { current, prior, project, projectId, costs, ...metrics } = group;
      // Require sustained activity on both sides, not a single large context load.
      const supported = current.count >= 3 && current.last - current.first >= minute
        && prior.count >= 5 && prior.last - prior.first >= 5 * minute;
      const factor = current.tokens * 3 / prior.tokens;
      const burn = supported && prior.tokens >= 15_000 && current.tokens >= 25_000
        && factor >= rules.burnRateSpike.factor;
      const threshold = rules.cacheHitDrop[group.provider === "claude" ? "claudeThresholdPercent" : "codexThresholdPercent"];
      const before = prior.hits * 100 / prior.prompt;
      const after = current.hits * 100 / current.prompt;
      const dropped = supported && prior.prompt >= 10_000 && current.prompt >= 10_000
        && before >= threshold && after < threshold && before - after >= 5;
      return {
        ...metrics, project: label(project, projectId), session: this.numbers.get(key)!,
        modelCosts: Array.from(costs, ([model, costUSD]) => ({ model, costUSD })),
        tokensPerMinute: current.tokens / 5,
        burnFactor: burn ? factor : null,
        cacheDrop: dropped ? { before, after } : null,
      };
    }).sort((a, b) => b.last - a.last);
  }
}
