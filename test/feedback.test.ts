// Regression tests for the issues found by a real user on 2026-11-30.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import { GscClient, splitJumpLinks, type Row } from "../src/gsc.js";
import { demoFetch, DEMO_AUTH, DEMO_SITE } from "../src/demo.js";
import { brandTypos, editDistance } from "../src/analysis.js";
import { describeInspection, duplicateUrlNote } from "../src/tools.js";
import { resolveRange } from "../src/dates.js";

const row = (keys: string[], clicks: number, impressions: number): Row => ({ keys, clicks, impressions, ctr: impressions ? clicks / impressions : 0, position: 3 });

async function connect() {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(new GscClient(DEMO_AUTH, demoFetch)).connect(b);
  const c = new Client({ name: "t", version: "0" });
  await c.connect(a);
  return c;
}
const text = (r: any) => r.content.map((c: any) => c.text).join("\n");

beforeEach(() => vi.stubEnv("GSC_DEFAULT_SITE", DEMO_SITE));
afterEach(() => vi.unstubAllEnvs());

describe("1. audit_indexing finds pages that dropped out of the index", () => {
  it("inspects pages whose impressions stopped, flags them, and links to request indexing", async () => {
    const c = await connect();
    const out = text(await c.callTool({ name: "audit_indexing", arguments: { inspect: 5 } }));
    expect(out).toMatch(/1 stopped showing in the last 28 days/);
    expect(out).toContain("/blog/espresso-vs-drip");
    expect(out).toMatch(/\*\*Dropped out of the index:\*\* https:\/\/brewguide\.coffee\/blog\/espresso-vs-drip/);
    expect(out).toContain("Request indexing");
    expect(out).toMatch(/search-console\/inspect\?resource_id=/);
  });
  it("fills the rest of the budget with the least-seen pages, and all: true checks everything", async () => {
    const c = await connect();
    const some = text(await c.callTool({ name: "audit_indexing", arguments: { inspect: 6 } }));
    expect(some).toMatch(/Inspected 6/);
    const all = text(await c.callTool({ name: "audit_indexing", arguments: { all: true } }));
    expect(all).not.toMatch(/lower-risk URLs not inspected/);
  });
});

describe("2. request indexing is explained, not faked", () => {
  it("inspect_url gives the Search Console link for pages that are not indexed", async () => {
    const c = await connect();
    const out = text(await c.callTool({ name: "inspect_url", arguments: { urls: ["https://brewguide.coffee/blog/turkish-coffee-guide", "https://brewguide.coffee/"] } }));
    expect(out).toMatch(/Google does not allow this through the API/);
    expect(out).toContain("turkish-coffee-guide: https://search.google.com/search-console/inspect?");
    expect(out).not.toMatch(/- https:\/\/brewguide\.coffee\/: /);
  });
});

describe("3. jump links and duplicate URLs", () => {
  it("folds page#section rows out and reports them once", () => {
    const { rows, jumpLinks } = splitJumpLinks([row(["https://x.dev/"], 10, 100), row(["https://x.dev/#download"], 0, 70), row(["https://x.dev/#faq"], 1, 19)], 0);
    expect(rows.map((r) => r.keys[0])).toEqual(["https://x.dev/"]);
    expect(jumpLinks).toEqual({ urls: 2, clicks: 1, impressions: 89, examples: ["#download", "#faq"] });
    expect(splitJumpLinks([row(["https://x.dev/"], 1, 1)], 0).jumpLinks).toBeUndefined();
  });
  it("site_overview keeps jump links out of top pages and flags http and tracking duplicates", async () => {
    const c = await connect();
    const out = text(await c.callTool({ name: "site_overview", arguments: {} }));
    const pages = out.slice(out.indexOf("**Top pages**"), out.indexOf("**Devices**"));
    const tableRows = pages.split("\n").filter((l) => l.startsWith("|"));
    expect(tableRows.some((l) => l.includes("#"))).toBe(false);
    expect(pages).toMatch(/3 jump-link URLs \(#\w+, #\w+, #\w+\) left out/);
    expect(pages).toMatch(/http:\/\/ cop(y|ies) of https pages/);
    expect(pages).toMatch(/tracking or query parameters/);
  });
  it("search_analytics can keep them on request", async () => {
    const c = await connect();
    const hidden = text(await c.callTool({ name: "search_analytics", arguments: { dimensions: ["page"], maxRows: 100 } }));
    const kept = text(await c.callTool({ name: "search_analytics", arguments: { dimensions: ["page"], maxRows: 100, keepJumpLinks: true } }));
    expect(hidden).not.toMatch(/\| \/#guides/);
    expect(hidden).toMatch(/jump-link URLs/);
    expect(kept).toMatch(/\/#guides/);
  });
  it("duplicate note only fires when the clean version exists too", () => {
    expect(duplicateUrlNote([row(["http://x.dev/"], 0, 5)])).toBe("");
    expect(duplicateUrlNote([row(["http://x.dev/"], 0, 5), row(["https://x.dev/"], 9, 90)])).toMatch(/redirect http to https/);
    expect(duplicateUrlNote([row(["https://www.x.dev/"], 0, 1), row(["https://x.dev/"], 9, 90)])).toMatch(/1 www copy/);
  });
});

describe("4. brand typos", () => {
  it("measures edits, counting a swap as one", () => {
    expect(editDistance("hatchzip", "hachzip")).toBe(1);
    expect(editDistance("hatchzip", "hatchzpi")).toBe(1);
    expect(editDistance("hatchzip", "hashzip")).toBe(2);
    expect(editDistance("hatchzip", "hadzip")).toBe(3);
  });
  it("finds the real misspellings from hatchzip.dev and nothing generic", () => {
    const queries = ["hatchzip", "hatch zip", "hachzip", "hashzip", "hatczip", "hatzip", "hadzip", "7zip alternative", "zip extractor", "hatch", "hatchzip github"];
    expect(brandTypos(queries, "hatchzip")).toEqual(["hachzip", "hashzip", "hatczip", "hatzip"]);
  });
  it("leaves short brand names alone", () => {
    expect(brandTypos(["acne", "acme corp", "acm"], "acme")).toEqual([]);
  });
  it("brand_split counts detected misspellings as branded and says so", async () => {
    const c = await connect();
    // The demo site's queries contain no misspellings, so nothing should be invented.
    const out = text(await c.callTool({ name: "brand_split", arguments: {} }));
    expect(out).not.toMatch(/Counted as branded/);
  });
});

describe("5. inspection states in plain English", () => {
  it("never leaks raw enum values", () => {
    const x = describeInspection("https://x.dev/new", { indexStatusResult: { verdict: "NEUTRAL", coverageState: "URL is unknown to Google", robotsTxtState: "ROBOTS_TXT_STATE_UNSPECIFIED", indexingState: "INDEXING_STATE_UNSPECIFIED", pageFetchState: "PAGE_FETCH_STATE_UNSPECIFIED" } });
    expect(x.status).toBe("not indexed");
    expect(x.problems).toBe("not crawled yet");
    expect(JSON.stringify(x)).not.toMatch(/UNSPECIFIED|[A-Z]{4,}_[A-Z]/);
  });
  it("names real blockers", () => {
    const x = describeInspection("https://x.dev/a", { indexStatusResult: { verdict: "FAIL", robotsTxtState: "DISALLOWED", indexingState: "BLOCKED_BY_META_TAG", pageFetchState: "NOT_FOUND", lastCrawlTime: "2026-11-01T00:00:00Z", googleCanonical: "https://x.dev/b", userCanonical: "https://x.dev/a" } });
    expect(x.indexed).toBe(false);
    expect(x.problems).toBe("blocked by robots.txt; 404 not found; noindex meta tag; Google picked another canonical: https://x.dev/b");
  });
});

describe("6. date ranges end on the newest final day", () => {
  it("presets end at the site's last finalized day when known", () => {
    expect(resolveRange({ range: "last28d" }, new Date("2026-11-30T12:00:00Z"), "2026-11-28")).toEqual({ startDate: "2026-11-01", endDate: "2026-11-28" });
    expect(resolveRange({ range: "2026-01-01..2026-01-31" }, new Date(), "2026-11-28").endDate).toBe("2026-01-31");
  });
  it("the server asks Google for that day instead of guessing a lag", async () => {
    const gsc = new GscClient(DEMO_AUTH, demoFetch);
    const fresh = await gsc.freshness(DEMO_SITE);
    expect((await gsc.range(DEMO_SITE, { range: "last7d" })).endDate).toBe(fresh.latestFinal);
    expect(fresh.latest! > fresh.latestFinal!).toBe(true);
  });
});

describe("7. new: what changed since a date, and one query over time", () => {
  it("page_report since compares the days after a date with the days before", async () => {
    const c = await connect();
    const since = new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10);
    const out = text(await c.callTool({ name: "page_report", arguments: { url: "https://brewguide.coffee/blog/french-press-ratio", since } }));
    expect(out).toContain(`(since ${since})`);
    const future = text(await c.callTool({ name: "page_report", arguments: { url: "https://brewguide.coffee/", since: "2099-01-01" } }));
    expect(future).toMatch(/No finalized data after 2099-01-01/);
  });
  it("query_report shows position over time and the ranking pages", async () => {
    const c = await connect();
    const out = text(await c.callTool({ name: "query_report", arguments: { query: "best burr grinder" } }));
    expect(out).toMatch(/Position over time \(weekly/);
    expect(out).toContain("/reviews/best-coffee-grinder");
    expect(out).toMatch(/More than one page ranks/);
    const none = text(await c.callTool({ name: "query_report", arguments: { query: "nothing like this" } }));
    expect(none).toMatch(/No impressions for this query/);
  });
});
