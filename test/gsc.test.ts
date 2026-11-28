import { afterEach, describe, expect, it, vi } from "vitest";
import { GscClient, bareHost, type Site } from "../src/gsc.js";

type Handler = (url: URL, init: RequestInit & { json?: any }) => Response | Promise<Response>;

function json(data: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });
}

function mockFetch(handler: Handler) {
  const calls: { url: URL; body: any; auth: string | null }[] = [];
  const fn = vi.fn(async (input: any, init: RequestInit = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, body, auth: new Headers(init.headers).get("authorization") });
    return handler(url, { ...init, json: body });
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

const auth = (token = "t") => ({ headers: async () => new Headers({ authorization: `Bearer ${token}` }) });
const sitesResponse = (sites: Site[]) => json({ siteEntry: sites });

/** Fake analytics backend holding `total` rows, honoring rowLimit/startRow exactly like Google. */
function analyticsBackend(total: number, sites: Site[] = [{ siteUrl: "sc-domain:x.com", permissionLevel: "siteOwner" }]) {
  return mockFetch((url, init) => {
    if (url.pathname.endsWith("/sites")) return sitesResponse(sites);
    const { rowLimit, startRow } = init.json;
    const n = Math.max(0, Math.min(rowLimit, total - startRow));
    return json({ rows: Array.from({ length: n }, (_, i) => ({ keys: [`q${startRow + i}`], clicks: 1, impressions: 2, ctr: 0.5, position: 3 })) });
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("pagination and truncation", () => {
  it.each([
    [0, 100, 0, false],
    [99, 100, 99, false],
    [100, 100, 100, false],
    [101, 100, 100, true],
    [25_000, 25_000, 25_000, false],
    [25_001, 25_000, 25_000, true],
    [60_000, 50_000, 50_000, true],
    [50_000, 100_000, 50_000, false],
  ])("%i rows available, maxRows %i: gets %i, truncated=%s", async (total, maxRows, expected, truncated) => {
    const m = analyticsBackend(total);
    const c = new GscClient(auth(), m.fetch);
    const res = await c.queryAll("sc-domain:x.com", { startDate: "2026-01-01", endDate: "2026-01-28", dimensions: ["query"], maxRows });
    expect(res.rows).toHaveLength(expected);
    expect(res.truncated).toBe(truncated);
    expect(new Set(res.rows.map((r) => r.keys[0])).size).toBe(expected);
    for (const call of m.calls.filter((x) => x.body)) expect(call.body.rowLimit).toBeLessThanOrEqual(25_000);
  });

  it("sends filters, filterLists, type and data state in Google's format", async () => {
    const m = analyticsBackend(1);
    const c = new GscClient(auth(), m.fetch);
    await c.query("sc-domain:x.com", {
      startDate: "2026-01-01",
      endDate: "2026-01-02",
      dimensions: ["hour"],
      filters: [{ dimension: "page", operator: "contains", expression: "/blog/" }],
      filterLists: [{ dimension: "country", values: ["usa", "gbr"] }],
      type: "webMultimodal",
    });
    const body = m.calls.find((x) => x.body)!.body;
    expect(body.dimensionFilterGroups).toEqual([{ groupType: "and", filters: [{ dimension: "page", operator: "contains", expression: "/blog/" }] }]);
    expect(body.filterLists).toEqual([{ dimension: "country", values: ["usa", "gbr"] }]);
    expect(body.type).toBe("webMultimodal");
    expect(body.dataState).toBe("hourly_all");
  });

  it("URL-encodes the property in the path", async () => {
    const m = analyticsBackend(1, [{ siteUrl: "https://x.com/", permissionLevel: "siteOwner" }]);
    await new GscClient(auth(), m.fetch).query("https://x.com/", { startDate: "2026-01-01", endDate: "2026-01-02" });
    expect(m.calls.find((x) => x.body)!.url.pathname).toContain("/sites/https%3A%2F%2Fx.com%2F/searchAnalytics/query");
  });

  it("fills in empty keys for dimensionless totals", async () => {
    const m = mockFetch((url) => (url.pathname.endsWith("/sites") ? sitesResponse([]) : json({ rows: [{ clicks: 5, impressions: 10, ctr: 0.5, position: 2 }] })));
    const t = await new GscClient(auth(), m.fetch).totals("sc-domain:x.com", { startDate: "2026-01-01", endDate: "2026-01-02" });
    expect(t.keys).toEqual([]);
    expect(t.clicks).toBe(5);
  });
});

describe("resolveSite", () => {
  const sites: Site[] = [
    { siteUrl: "sc-domain:example.com", permissionLevel: "siteOwner" },
    { siteUrl: "https://example.com/blog/", permissionLevel: "siteFullUser" },
    { siteUrl: "https://myexample.com/", permissionLevel: "siteOwner" },
    { siteUrl: "http://other.org/", permissionLevel: "siteOwner" },
    { siteUrl: "https://www.other.org/", permissionLevel: "siteOwner" },
    { siteUrl: "https://unverified.dev/", permissionLevel: "siteUnverifiedUser" },
  ];
  const client = () => new GscClient(auth(), mockFetch(() => sitesResponse(sites)).fetch);

  it.each([
    ["sc-domain:example.com", "sc-domain:example.com"],
    ["example.com", "sc-domain:example.com"],
    ["www.example.com", "sc-domain:example.com"],
    ["https://example.com", "sc-domain:example.com"],
    ["https://shop.example.com/cart", "sc-domain:example.com"],
    ["https://example.com/blog/post-1", "https://example.com/blog/"],
    ["https://example.com/blog/", "https://example.com/blog/"],
    ["myexample.com", "https://myexample.com/"],
    ["https://myexample.com/page", "https://myexample.com/"],
    ["other.org", "https://www.other.org/"],
    ["http://other.org/x", "http://other.org/"],
    ["  example.com  ", "sc-domain:example.com"],
  ])("%s resolves to %s", async (input, expected) => {
    expect(await client().resolveSite(input)).toBe(expected);
  });

  it("does not confuse overlapping hostnames", async () => {
    // example.com must never resolve to myexample.com or the reverse
    expect(await client().resolveSite("myexample.com")).not.toBe("sc-domain:example.com");
    await expect(client().resolveSite("ample.com")).rejects.toThrow(/No Search Console property/);
  });

  it("ignores unverified properties", async () => {
    await expect(client().resolveSite("unverified.dev")).rejects.toThrow(/No Search Console property/);
  });

  it("asks which site when several exist and none is named", async () => {
    await expect(client().resolveSite()).rejects.toThrow(/Which site\?/);
  });

  it("uses the only property, or GSC_DEFAULT_SITE", async () => {
    const one = new GscClient(auth(), mockFetch(() => sitesResponse([sites[0]])).fetch);
    expect(await one.resolveSite()).toBe("sc-domain:example.com");
    vi.stubEnv("GSC_DEFAULT_SITE", "myexample.com");
    expect(await client().resolveSite()).toBe("https://myexample.com/");
  });

  it("honors the GSC_ALLOWED_SITES allowlist", async () => {
    vi.stubEnv("GSC_ALLOWED_SITES", "example.com");
    const c = client();
    const listed = (await c.listSites()).map((s) => s.siteUrl);
    expect(listed).toEqual(["https://example.com/blog/", "sc-domain:example.com"]);
    await expect(c.resolveSite("myexample.com")).rejects.toThrow();
  });
});

describe("bareHost", () => {
  it.each([
    ["sc-domain:Example.com", "example.com"],
    ["https://www.example.com/path?q=1", "example.com"],
    ["http://sub.example.com", "sub.example.com"],
  ])("%s -> %s", (a, b) => expect(bareHost(a)).toBe(b));
});

describe("errors and retries", () => {
  it("retries 429 and 5xx, then succeeds", async () => {
    let n = 0;
    const m = mockFetch((url) => {
      if (url.pathname.endsWith("/sites")) return sitesResponse([]);
      n++;
      return n < 3 ? json({ error: { message: "slow down" } }, n === 1 ? 429 : 503, { "retry-after": "0" }) : json({ rows: [] });
    });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const p = new GscClient(auth(), m.fetch).query("sc-domain:x.com", { startDate: "2026-01-01", endDate: "2026-01-02" });
    await vi.runAllTimersAsync();
    expect(await p).toEqual([]);
    vi.useRealTimers();
    expect(n).toBe(3);
  });

  it("explains 403 in plain language and does not retry", async () => {
    let n = 0;
    const m = mockFetch((url) => {
      if (url.pathname.endsWith("/sites")) return sitesResponse([]);
      n++;
      return json({ error: { message: "User does not have sufficient permission" } }, 403);
    });
    await expect(new GscClient(auth(), m.fetch).query("sc-domain:x.com", { startDate: "2026-01-01", endDate: "2026-01-02" })).rejects.toThrow(/Users and permissions/);
    expect(n).toBe(1);
  });

  it("turns network failures into a readable error", async () => {
    const failing = vi.fn(async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const p = new GscClient(auth(), failing).listSites().catch((e) => e);
    await vi.runAllTimersAsync();
    const err = await p;
    vi.useRealTimers();
    expect(String(err.message)).toMatch(/fetch failed/);
  });
});

describe("cache", () => {
  it("serves identical analytics requests once", async () => {
    const m = analyticsBackend(5);
    const c = new GscClient(auth(), m.fetch);
    const q = { startDate: "2026-01-01", endDate: "2026-01-28", dimensions: ["query" as const] };
    await Promise.all([c.query("sc-domain:x.com", q), c.query("sc-domain:x.com", q)]);
    await c.query("sc-domain:x.com", q);
    expect(m.calls.filter((x) => x.body).length).toBe(1);
    c.clearCache();
    await c.query("sc-domain:x.com", q);
    expect(m.calls.filter((x) => x.body).length).toBe(2);
  });

  it("does not cache failures", async () => {
    let fail = true;
    const m = mockFetch((url) => {
      if (url.pathname.endsWith("/sites")) return sitesResponse([]);
      if (fail) return json({ error: { message: "bad" } }, 400);
      return json({ rows: [] });
    });
    const c = new GscClient(auth(), m.fetch);
    const q = { startDate: "2026-01-01", endDate: "2026-01-02" };
    await expect(c.query("sc-domain:x.com", q)).rejects.toThrow();
    fail = false;
    await expect(c.query("sc-domain:x.com", q)).resolves.toEqual([]);
  });
});

describe("multiple accounts", () => {
  it("routes each property to the account that can see it, preferring higher permission", async () => {
    const m = mockFetch((url, init) => {
      const who = new Headers(init.headers).get("authorization");
      if (url.pathname.endsWith("/sites")) {
        return who === "Bearer a"
          ? sitesResponse([{ siteUrl: "sc-domain:a.com", permissionLevel: "siteOwner" }, { siteUrl: "sc-domain:shared.com", permissionLevel: "siteRestrictedUser" }])
          : sitesResponse([{ siteUrl: "sc-domain:b.com", permissionLevel: "siteOwner" }, { siteUrl: "sc-domain:shared.com", permissionLevel: "siteOwner" }]);
      }
      return json({ rows: [] });
    });
    const c = new GscClient({ accounts: async () => [{ name: "work", auth: auth("a") }, { name: "agency", auth: auth("b") }] }, m.fetch);
    const sites = await c.listSites();
    expect(sites.map((s) => `${s.siteUrl}@${s.account}`)).toEqual(["sc-domain:a.com@work", "sc-domain:b.com@agency", "sc-domain:shared.com@agency"]);
    for (const [site, token] of [["sc-domain:a.com", "Bearer a"], ["sc-domain:b.com", "Bearer b"], ["sc-domain:shared.com", "Bearer b"]]) {
      await c.query(site, { startDate: "2026-01-01", endDate: "2026-01-02" });
      expect(m.calls.at(-1)!.auth).toBe(token);
    }
  });

  it("keeps working when one account fails", async () => {
    const m = mockFetch((url, init) =>
      new Headers(init.headers).get("authorization") === "Bearer bad" ? json({ error: { message: "revoked" } }, 401) : sitesResponse([{ siteUrl: "sc-domain:ok.com", permissionLevel: "siteOwner" }]),
    );
    const c = new GscClient({ accounts: async () => [{ name: "bad", auth: auth("bad") }, { name: "good", auth: auth("good") }] }, m.fetch);
    expect((await c.listSites()).map((s) => s.siteUrl)).toEqual(["sc-domain:ok.com"]);
  });
});

describe("sitemapUrls", () => {
  it("follows a sitemap index and decodes CDATA and entities", async () => {
    const m = mockFetch((url) => {
      if (url.pathname === "/sitemap_index.xml")
        return new Response(`<?xml version="1.0"?><sitemapindex><sitemap><loc>https://x.com/a.xml</loc></sitemap><sitemap><loc>https://x.com/b.xml</loc></sitemap></sitemapindex>`);
      if (url.pathname === "/a.xml") return new Response(`<urlset><url><loc>https://x.com/1</loc></url><url><loc> <![CDATA[https://x.com/2?a=1&b=2]]> </loc></url></urlset>`);
      if (url.pathname === "/b.xml") return new Response(`<urlset><url><loc>https://x.com/3?a=1&amp;b=2</loc></url></urlset>`);
      return new Response("", { status: 404 });
    });
    const urls = await new GscClient(auth(), m.fetch).sitemapUrls("https://x.com/sitemap_index.xml");
    expect(urls).toEqual(["https://x.com/1", "https://x.com/2?a=1&b=2", "https://x.com/3?a=1&b=2"]);
  });

  it("respects the URL limit and reports HTTP errors", async () => {
    const big = `<urlset>${Array.from({ length: 50 }, (_, i) => `<url><loc>https://x.com/${i}</loc></url>`).join("")}</urlset>`;
    const m = mockFetch((url) => (url.pathname === "/big.xml" ? new Response(big) : new Response("", { status: 404 })));
    const c = new GscClient(auth(), m.fetch);
    expect(await c.sitemapUrls("https://x.com/big.xml", 10)).toHaveLength(10);
    await expect(c.sitemapUrls("https://x.com/missing.xml")).rejects.toThrow(/HTTP 404/);
  });
});
