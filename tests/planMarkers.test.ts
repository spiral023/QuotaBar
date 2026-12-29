import { describe, expect, it } from "vitest";
import type { PlanPeriod } from "../src/config/settings";
import { planChangePoints } from "../src/pricing/plan-cost";
import { rendererHarness } from "./helpers/rendererHarness";

function charts() {
  const h = rendererHarness({});
  h.run("src/renderer/tabs/models-calc.js");
  h.run("src/renderer/shared/charts.js");
  return h.QB.charts;
}

const plans: PlanPeriod[] = ([
  { id: "1", name: "Pro", provider: "claude", startsAt: "2026-05-16T22:00:00Z", endsAt: null },
  { id: "2", name: "Business Standard", provider: "codex", startsAt: "2025-09-24T20:00:00Z", endsAt: "2026-09-01T10:00:00Z" },
  { id: "3", name: "Premium Seat", provider: "codex", startsAt: "2026-09-01T10:00:00Z", endsAt: null },
] as const).map(p => ({ ...p, amount: 10, currency: "USD" }));

const changes = (["claude", "codex"] as const).flatMap(provider =>
  planChangePoints(plans, provider, "2026-01-01", "2026-12-29", "Europe/Vienna"));

describe("plan markers", () => {
  it.each([
    ["hourly", ["2026-05-16 22:00", "2026-05-17 00:00", "2026-09-01 11:00", "2026-09-01 12:00"]],
    ["daily", ["2026-05-16", "2026-05-17", "2026-08-31", "2026-09-01"]],
    ["weekly", ["2026-W01", "2026-W20", "2026-W21", "2026-W36", "2026-W37"]],
    ["weekly", ["2026-05-04", "2026-05-11", "2026-05-18", "2026-08-31", "2026-09-07"]],
    ["monthly", ["2026-04", "2026-05", "2026-06", "2026-09", "2026-10"]],
    ["monthly", ["2026-04-01", "2026-05-01", "2026-06-01", "2026-09-01", "2026-10-01"]],
  ] as const)("matches %s buckets %j", (resolution, keys) => {
    expect(charts().mapChangesToIndex(changes, keys, resolution, "all")).toEqual([
      { label: "Pro", _index: 1 }, { label: "Business Standard → Premium Seat", _index: 3 },
    ]);
  });

  it("omits filtered providers, missing periods and out-of-range markers", () => {
    const map = charts().mapChangesToIndex;
    expect(map(changes, ["2026-05", "2026-09"], "monthly", "claude")).toEqual([{ label: "Pro", _index: 0 }]);
    expect(map(changes, ["2026-04", "2026-06", "2026-08"], "monthly")).toEqual([]);
    expect(map(changes, [], "daily")).toEqual([]);
  });

  it("uses the ISO week year across New Year", () => {
    expect(charts().mapChangesToIndex([{ day: "2027-01-01", label: "Start" }],
      ["2026-W52", "2026-W53", "2027-W01"], "weekly")).toEqual([{ label: "Start", _index: 1 }]);
  });

  it("keeps a gap between two plans on the same day visible", () => {
    const points = planChangePoints([
      plans[1], { ...plans[2], startsAt: "2026-09-01T14:00:00Z" },
    ], "codex", "2026-09-01", "2026-09-01", "Europe/Vienna");
    expect(points.map(p => [p.hour, p.label])).toEqual([
      ["2026-09-01 12:00", "Business Standard ends"], ["2026-09-01 16:00", "Premium Seat"],
    ]);
  });

  it("stacks labels sharing the rightmost position inside the plot", () => {
    const labels: number[][] = [];
    const noop = () => undefined;
    const ctx = {
      save: noop, restore: noop, setLineDash: noop, beginPath: noop, moveTo: noop, lineTo: noop, stroke: noop,
      fillRect: noop, measureText: () => ({ width: 80 }),
      fillText: (_label: string, x: number, y: number) => labels.push([x, y]),
    };
    charts().planChangePlugin.afterDatasetsDraw({
      ctx, chartArea: { left: 20, right: 200, top: 0, bottom: 100 }, scales: { x: { getPixelForValue: () => 200 } },
    }, {}, { changes: changes.map(p => ({ label: p.label, _index: 1 })) });
    expect(labels).toHaveLength(2);
    expect(labels.every(([x]) => x >= 20 && x + 80 <= 200)).toBe(true);
    expect(labels[1][1] - labels[0][1]).toBeGreaterThanOrEqual(10);
  });

  it("filters by local calendar day and distinguishes repeated hours", () => {
    const day = "2026-05-16";
    expect(planChangePoints(plans, "claude", day, day, "UTC")).toHaveLength(1);
    expect(planChangePoints(plans, "claude", day, day, "Europe/Vienna")).toEqual([]);
    const repeated = planChangePoints([{ ...plans[0], startsAt: "2026-10-25T00:15:00Z", endsAt: "2026-10-25T01:15:00Z" }],
      "claude", "2026-10-25", "2026-10-25", "Europe/Vienna");
    expect(charts().mapChangesToIndex(repeated,
      ["2026-10-25 02:00 A UTC+02:00", "2026-10-25 02:00 B UTC+01:00"], "hourly"))
      .toEqual([{ label: "Pro", _index: 0 }, { label: "Pro ends", _index: 1 }]);
  });
});
