import { describe, expect, it } from "vitest";
import { daysBetween, previousPeriod, resolveRange, yearAgo } from "../src/dates.js";
import { delta, pct, signedPct, table } from "../src/format.js";
import { defaultBrand, parseFilter } from "../src/tools.js";

// 2026-03-10 18:00 UTC is 11:00 in Los Angeles; 2026-03-11 06:00 UTC is still 2026-03-10 there.
const now = new Date("2026-03-10T18:00:00Z");

describe("resolveRange", () => {
  it("ends three days back in Pacific time and spans the preset exactly", () => {
    const r = resolveRange({ range: "last28d" }, now);
    expect(r).toEqual({ startDate: "2026-02-08", endDate: "2026-03-07" });
    expect(daysBetween(r)).toBe(28);
    expect(daysBetween(resolveRange({ range: "last16m" }, now))).toBe(486);
  });
  it("uses the Pacific date, not UTC, near midnight", () => {
    expect(resolveRange({ range: "last7d" }, new Date("2026-03-11T06:00:00Z")).endDate).toBe("2026-03-07");
  });
  it("defaults to last28d and supports fresh data", () => {
    expect(resolveRange({}, now)).toEqual(resolveRange({ range: "last28d" }, now));
    expect(resolveRange({ fresh: true }, now).endDate).toBe("2026-03-09");
  });
  it("accepts custom ranges as a..b or start/end", () => {
    expect(resolveRange({ range: "2026-01-01..2026-01-31" })).toEqual({ startDate: "2026-01-01", endDate: "2026-01-31" });
    expect(resolveRange({ range: " 2026-01-01 .. 2026-01-01 " })).toEqual({ startDate: "2026-01-01", endDate: "2026-01-01" });
    expect(resolveRange({ startDate: "2026-01-01", endDate: "2026-01-02" }).endDate).toBe("2026-01-02");
  });
  it.each([["last99d"], ["2026-02-01..2026-01-01"], ["2026-13-01..2026-13-02"], ["2026-1-1..2026-1-2"], ["2026-01-01.."]])("rejects %s", (range) => {
    expect(() => resolveRange({ range })).toThrow();
  });
});

describe("period math", () => {
  it("previous period has the same length and ends the day before", () => {
    const p = previousPeriod({ startDate: "2026-03-01", endDate: "2026-03-28" });
    expect(p).toEqual({ startDate: "2026-02-01", endDate: "2026-02-28" });
  });
  it("crosses year boundaries", () => {
    expect(previousPeriod({ startDate: "2026-01-01", endDate: "2026-01-07" })).toEqual({ startDate: "2025-12-25", endDate: "2025-12-31" });
  });
  it("year ago handles a leap day", () => {
    expect(yearAgo({ startDate: "2028-02-29", endDate: "2028-03-01" })).toEqual({ startDate: "2027-03-01", endDate: "2027-03-01" });
  });
});

describe("parseFilter", () => {
  it("parses several filters with aliases and normalizes country and device", () => {
    expect(parseFilter('page contains /blog/; country = USA and device is mobile; query regex "^how"')).toEqual([
      { dimension: "page", operator: "contains", expression: "/blog/" },
      { dimension: "country", operator: "equals", expression: "usa" },
      { dimension: "device", operator: "equals", expression: "MOBILE" },
      { dimension: "query", operator: "includingRegex", expression: "^how" },
    ]);
  });
  it("keeps spaces inside values and ignores empty input", () => {
    expect(parseFilter("query notContains cold brew")[0].expression).toBe("cold brew");
    expect(parseFilter("")).toEqual([]);
    expect(parseFilter(undefined)).toEqual([]);
  });
  it.each(["pages contains x", "page likes x", "page"])("rejects %s", (f) => {
    expect(() => parseFilter(f)).toThrow(/Could not read filter/);
  });
});

describe("format", () => {
  it("escapes pipes and newlines in cells", () => {
    expect(table(["a"], [["x|y\nz"]])).toBe("| a |\n| --- |\n| x\\|y z |");
    expect(table(["a"], [])).toBe("_No rows._");
  });
  it("prints changes honestly", () => {
    expect(delta(10, 0)).toBe("new");
    expect(delta(0, 0)).toBe("-");
    expect(delta(50, 100)).toBe("-50.0%");
    expect(signedPct(null)).toBe("new");
    expect(pct(Number.NaN)).toBe("-");
  });
});

describe("defaultBrand", () => {
  it.each([
    ["sc-domain:breakscale.tech", ["breakscale", "break scale", "Break-Scale"], ["break the scale"]],
    ["https://www.acme.co.uk/", ["acme", "acme login"], ["acne"]],
    ["https://blog.acme.com/", ["acme"], []],
    ["sc-domain:my-site.io", ["mysite", "my site", "my-site"], ["my other site"]],
  ])("%s", (site, hits, misses) => {
    const re = new RegExp(defaultBrand(site), "i");
    for (const h of hits) expect(re.test(h), h).toBe(true);
    for (const m of misses) expect(re.test(m), m).toBe(false);
  });
});
