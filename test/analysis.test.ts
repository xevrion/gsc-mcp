import { describe, expect, it } from "vitest";
import {
  anomalies,
  attributeChanges,
  buildCtrCurve,
  cannibalization,
  changePoint,
  classifyQuery,
  clusterQueries,
  compareRows,
  contentDecay,
  fallbackCtr,
  isConversational,
  linearFit,
  lowCtr,
  rollup,
  sectionOf,
  strikingDistance,
  updateImpact,
} from "../src/analysis.js";
import type { Row } from "../src/gsc.js";

const row = (keys: string[] | string, clicks: number, impressions: number, position: number): Row => ({
  keys: Array.isArray(keys) ? keys : [keys],
  clicks,
  impressions,
  ctr: impressions ? clicks / impressions : 0,
  position,
});

describe("fallbackCtr", () => {
  it("is monotonic and positive far down the results", () => {
    for (let p = 1; p < 60; p++) expect(fallbackCtr(p + 1)).toBeLessThanOrEqual(fallbackCtr(p));
    expect(fallbackCtr(100)).toBeGreaterThan(0);
  });
  it("treats positions below 1 as position 1", () => {
    expect(fallbackCtr(0.2)).toBe(fallbackCtr(1));
  });
});

describe("buildCtrCurve", () => {
  it("does not learn planted weak rows as normal on a small site", () => {
    // Five weak rows are most of the position-5 bucket; the old bucket-median approach
    // would have called them normal and hidden every low-CTR problem.
    const rows: Row[] = [];
    for (let i = 0; i < 5; i++) rows.push(row(`weak ${i}`, 20, 1000, 5));
    for (let i = 0; i < 4; i++) rows.push(row(`ok ${i}`, 53, 1000, 5));
    for (let p = 1; p <= 10; p++) for (let i = 0; i < 3; i++) rows.push(row(`q${p}-${i}`, Math.round(fallbackCtr(p) * 1000), 1000, p));
    const { curve } = buildCtrCurve(rows);
    const gaps = lowCtr(rows, curve, { maxPosition: 10, minImpressions: 100, threshold: 0.6 });
    expect(gaps.map((g) => g.key).sort()).toEqual(["weak 0", "weak 1", "weak 2", "weak 3", "weak 4"]);
  });

  it("scales to a site whose CTR is generally higher", () => {
    const rows = Array.from({ length: 40 }, (_, i) => row(`q${i}`, Math.round(fallbackCtr((i % 10) + 1) * 2 * 1000), 1000, (i % 10) + 1));
    const { siteFactor } = buildCtrCurve(rows);
    expect(siteFactor).toBeGreaterThan(1.8);
    expect(siteFactor).toBeLessThan(2.2);
  });

  it("never rises with position and survives empty input", () => {
    const { curve, siteFactor } = buildCtrCurve([]);
    expect(siteFactor).toBe(1);
    for (let p = 1; p < 30; p++) expect(curve(p + 1)).toBeLessThanOrEqual(curve(p));
  });

  it("ignores rows outside positions 1-20 and with tiny impressions", () => {
    const junk = [row("deep", 500, 1000, 45), row("tiny", 5, 6, 3)];
    expect(buildCtrCurve(junk).personalized).toEqual([]);
  });
});

describe("strikingDistance", () => {
  const curve = () => 0.1;
  it("respects bounds inclusively and sorts by potential", () => {
    const rows = [row("a", 1, 1000, 4), row("b", 0, 2000, 20), row("c", 0, 5000, 3.9), row("d", 0, 5000, 20.1), row("e", 0, 49, 10)];
    const out = strikingDistance(rows, curve, { minPosition: 4, maxPosition: 20, minImpressions: 50, targetPosition: 3 });
    expect(out.map((o) => o.key)).toEqual(["b", "a"]);
    expect(out[0].potentialClicks).toBe(200);
  });
  it("never reports negative potential", () => {
    const out = strikingDistance([row("x", 900, 1000, 5)], curve, { minPosition: 4, maxPosition: 20, minImpressions: 1, targetPosition: 3 });
    expect(out[0].potentialClicks).toBe(0);
  });
});

describe("cannibalization", () => {
  it("scores split queries with a concentration index", () => {
    const rows = [row(["shoes", "/a"], 10, 500, 5), row(["shoes", "/b"], 10, 500, 6), row(["hats", "/a"], 50, 990, 2), row(["hats", "/b"], 0, 10, 40)];
    const g = cannibalization(rows, { minImpressions: 100, minShare: 0.1 });
    expect(g).toHaveLength(1);
    expect(g[0].query).toBe("shoes");
    expect(g[0].conflict).toBeCloseTo(0.5);
  });
  it("skips site: and inurl: operator searches", () => {
    const rows = [row(["site:example.com", "/a"], 1, 500, 1), row(["site:example.com", "/b"], 1, 500, 1)];
    expect(cannibalization(rows, { minImpressions: 1, minShare: 0 })).toEqual([]);
  });
});

describe("compareRows", () => {
  it("handles rows that only exist on one side", () => {
    const out = compareRows([row("new", 5, 10, 3)], [row("gone", 7, 20, 4)]);
    const gone = out.find((x) => x.key === "gone")!;
    const fresh = out.find((x) => x.key === "new")!;
    expect(gone.clicksDelta).toBe(-7);
    expect(fresh.clicksPct).toBeNull();
    expect(gone.clicksPct).toBe(-1);
  });
});

describe("linearFit", () => {
  it("fits a perfect line", () => {
    const f = linearFit([10, 8, 6, 4]);
    expect(f.slope).toBeCloseTo(-2);
    expect(f.r2).toBeCloseTo(1);
  });
  it("handles flat and tiny series", () => {
    expect(linearFit([5, 5, 5]).r2).toBe(0);
    expect(linearFit([3]).slope).toBe(0);
    expect(linearFit([]).slope).toBe(0);
  });
});

describe("contentDecay", () => {
  const period = (clicks: number, position: number, impressions = 1000) => [row("/p", clicks, impressions, position)];
  it("flags a steady decline and names a ranking cause", () => {
    const periods = [period(100, 3), period(90, 3.5), period(75, 4), period(60, 5), period(50, 6), period(40, 7)];
    const [d] = contentDecay(periods, { minClicks: 20, minDecline: 0.25, minR2: 0.5 });
    expect(d.key).toBe("/p");
    expect(d.cause).toBe("ranking");
    expect(d.change).toBeLessThan(-0.4);
  });
  it("ignores one bad period in otherwise flat traffic", () => {
    const periods = [period(100, 3), period(100, 3), period(100, 3), period(100, 3), period(100, 3), period(30, 3)];
    expect(contentDecay(periods, { minClicks: 20, minDecline: 0.25, minR2: 0.5 })).toEqual([]);
  });
  it("handles a page that disappeared entirely", () => {
    const periods = [period(80, 3), period(60, 4), period(40, 5), [], [], []];
    const [d] = contentDecay(periods, { minClicks: 20, minDecline: 0.25, minR2: 0.5 });
    expect(d.latest).toBe(0);
  });
  it("skips pages below the click floor", () => {
    expect(contentDecay([period(10, 3), period(5, 3), period(1, 3)], { minClicks: 20, minDecline: 0.25, minR2: 0.5 })).toEqual([]);
  });
});

describe("attributeChanges", () => {
  it("separates lost, ranking, ctr, demand and new", () => {
    const prev = [row("lost", 50, 500, 3), row("rank", 100, 1000, 2), row("ctr", 100, 1000, 4), row("demand", 100, 1000, 5)];
    const cur = [row("rank", 40, 1000, 5), row("ctr", 40, 1000, 4.1), row("demand", 50, 500, 5), row("new", 9, 90, 8)];
    const by = Object.fromEntries(attributeChanges(cur, prev).map((x) => [x.key, x.reason]));
    expect(by).toEqual({ lost: "lost", rank: "ranking", ctr: "ctr", demand: "demand", new: "new" });
  });
  it("treats a small slip at the very top as a ranking drop", () => {
    const [x] = attributeChanges([row("top", 60, 1000, 1.7)], [row("top", 100, 1000, 1.1)]);
    expect(x.reason).toBe("ranking");
  });
});

describe("changePoint", () => {
  const series = (vals: number[]) => vals.map((value, i) => ({ date: `2026-01-${String(i + 1).padStart(2, "0")}`, value }));
  it("finds the day a level shift starts", () => {
    const cp = changePoint(series([...Array(15).fill(100), ...Array(15).fill(50)]));
    expect(cp?.date).toBe("2026-01-16");
    expect(cp?.before).toBe(100);
    expect(cp?.after).toBe(50);
  });
  it("returns null on flat or short series", () => {
    expect(changePoint(series(Array(30).fill(100)))).toBeNull();
    expect(changePoint(series(Array(10).fill(100)))).toBeNull();
  });
});

describe("anomalies", () => {
  it("does not flag the weekly cycle but flags a real outage", () => {
    const vals = Array.from({ length: 70 }, (_, i) => (i % 7 === 5 || i % 7 === 6 ? 60 : 100));
    expect(anomalies(vals.map((value, i) => ({ date: String(i), value })))).toEqual([]);
    vals[60] = 20;
    const found = anomalies(vals.map((value, i) => ({ date: String(i), value })));
    expect(found.map((f) => f.date)).toEqual(["60"]);
    expect(found[0].z).toBeLessThan(-2.5);
  });
  it("needs four weeks of history", () => {
    expect(anomalies(Array.from({ length: 28 }, (_, i) => ({ date: String(i), value: i === 27 ? 0 : 100 })))).toEqual([]);
  });
});

describe("updateImpact", () => {
  it("compares two weeks before start with two weeks after end", () => {
    const days: Row[] = [];
    for (let d = 0; d < 60; d++) {
      const date = new Date(Date.UTC(2026, 0, 1 + d)).toISOString().slice(0, 10);
      days.push(row([date], date < "2026-01-25" ? 100 : 70, 1000, 5));
    }
    const [u] = updateImpact(days, [{ name: "Core", begin: "2026-01-20", end: "2026-01-24" }]);
    expect(u.before).toBe(100);
    expect(u.after).toBe(70);
    expect(u.change).toBeCloseTo(-0.3);
  });
  it("skips updates without enough data on both sides", () => {
    expect(updateImpact([row(["2026-01-01"], 1, 1, 1)], [{ name: "x", begin: "2026-01-02" }])).toEqual([]);
  });
});

describe("query intent", () => {
  it.each([
    ["acme login", "branded"],
    ["pizza near me", "local"],
    ["buy running shoes", "transactional"],
    ["nike vs adidas", "comparison"],
    ["how to tie shoes", "question"],
    ["best running shoes", "commercial"],
    ["running shoe drop explained", "informational"],
    ["is it safe to run every day?", "question"],
  ])("%s is %s", (q, intent) => {
    expect(classifyQuery(q, /acme/i)).toBe(intent);
  });
  it("detects conversational searches but not local ones", () => {
    expect(isConversational("what should i eat before a long run in the morning")).toBe(true);
    expect(isConversational("can i run with a sore knee")).toBe(true);
    expect(isConversational("running shoes")).toBe(false);
    expect(isConversational("cold brew recipe near me")).toBe(false);
  });
});

describe("clusterQueries", () => {
  it("skips words that appear in most queries", () => {
    const rows: Row[] = [];
    for (let i = 0; i < 12; i++) rows.push(row(`coffee grinder g${i}x`, 1, 100, 5));
    for (let i = 0; i < 12; i++) rows.push(row(`coffee kettle k${i}x`, 1, 50, 5));
    const topics = clusterQueries(rows).map((c) => c.topic);
    expect(topics).toContain("grinder");
    expect(topics).toContain("kettle");
    expect(topics).not.toContain("coffee");
  });
  it("handles unicode and empty input", () => {
    expect(clusterQueries([])).toEqual([]);
    const out = clusterQueries([row("café crème recette", 1, 10, 2), row("café crème maison", 1, 10, 2)]);
    expect(out[0].queries).toBe(2);
  });
});

describe("sectionOf and rollup", () => {
  it.each([
    ["https://x.com/", 1, "/ (home)"],
    ["https://x.com/about", 1, "/ (top-level pages)"],
    ["https://x.com/blog/post", 1, "/blog/"],
    ["https://x.com/blog/", 1, "/blog/"],
    ["https://x.com/blog/guides/post", 2, "/blog/guides/"],
    ["https://x.com/blog/post", 2, "/blog/"],
    ["not a url", 1, "not a url"],
  ])("%s at depth %i is %s", (url, depth, expected) => {
    expect(sectionOf(url, depth as number)).toBe(expected);
  });
  it("keeps subdomains apart on domain properties", () => {
    expect(sectionOf("https://docs.x.com/examples/a", 1, true)).toBe("docs.x.com/examples/");
    expect(sectionOf("https://www.x.com/", 1, true)).toBe("x.com/ (home)");
  });
  it("rolls up with impression-weighted position", () => {
    const [r] = rollup([row("a", 10, 100, 2), row("b", 10, 300, 6)], () => "/x/");
    expect(r.position).toBe(5);
    expect(r.keys[1]).toBe("2");
    expect(r.ctr).toBeCloseTo(0.05);
  });
});
