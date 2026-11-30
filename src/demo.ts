import type { HeaderProvider } from "./gsc.js";
import { fallbackCtr } from "./analysis.js";

// A deterministic, fictional coffee site with the problems a real one has:
// decaying posts, cannibalizing pages, weak titles, striking-distance queries.

export const DEMO_SITE = "sc-domain:brewguide.coffee";
const ORIGIN = "https://brewguide.coffee";

// Snapshot of Google's Search Status Dashboard so demo mode works offline.
const DEMO_UPDATES = [
  ["December 2026 core update", "2026-11-24", undefined],
  ["November 2026 core update", "2026-11-10", "2026-11-24"],
  ["September 2026 spam update", "2026-09-24", "2026-10-08"],
  ["August 2026 spam update", "2026-08-18", "2026-08-21"],
  ["June 2026 spam update", "2026-06-24", "2026-06-26"],
  ["May 2026 core update", "2026-05-21", "2026-06-02"],
  ["March 2026 core update", "2026-03-27", "2026-04-08"],
  ["March 2026 spam update", "2026-03-24", "2026-03-25"],
  ["December 2025 core update", "2025-12-11", "2025-12-29"],
].map(([external_desc, begin, end]) => ({ external_desc, begin: `${begin}T00:00:00+00:00`, end: end && `${end}T00:00:00+00:00`, service_name: "Ranking" }));

export const DEMO_AUTH: HeaderProvider = { headers: async () => new Headers() };

function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Pair {
  query: string;
  page: string;
  daily: number; // impressions per day today
  position: number;
  ctrFactor: number;
  trend: number; // fractional change per year, negative decays
  branded: boolean;
  stopDaysAgo?: number; // no impressions after this many days ago (a page that fell out of the index)
}

const PAGES: [string, string[], Partial<Pair>?][] = [
  ["/", ["brewguide", "brew guide coffee", "brewguide.coffee"], { position: 1.1, ctrFactor: 1.6, branded: true, daily: 90 }],
  ["/blog/pour-over-coffee-guide", ["pour over coffee", "how to make pour over coffee", "pour over ratio", "v60 recipe", "pour over technique"], { position: 3.2, daily: 420 }],
  ["/blog/french-press-ratio", ["french press ratio", "french press coffee to water ratio", "how much coffee for french press", "french press grams"], { position: 2.4, daily: 380, trend: -0.55 }],
  ["/blog/cold-brew-at-home", ["cold brew recipe", "how to make cold brew", "cold brew ratio", "cold brew concentrate"], { position: 6.8, daily: 610, trend: 0.4 }],
  ["/reviews/best-coffee-grinder", ["best coffee grinder", "best burr grinder", "coffee grinder reviews", "best grinder for espresso"], { position: 8.9, daily: 720 }],
  ["/reviews/best-espresso-machine-under-500", ["best espresso machine under 500", "budget espresso machine", "best home espresso machine"], { position: 11.4, daily: 540 }],
  ["/blog/aeropress-recipes", ["aeropress recipe", "best aeropress recipe", "inverted aeropress", "aeropress ratio"], { position: 4.6, daily: 300, ctrFactor: 0.35 }],
  ["/blog/coffee-grind-size-chart", ["coffee grind size chart", "grind size for french press", "grind size for pour over", "espresso grind size"], { position: 3.9, daily: 350, trend: 0.15 }],
  ["/blog/how-to-descale-coffee-maker", ["how to descale coffee maker", "descale coffee machine vinegar", "descaling solution"], { position: 5.3, daily: 260, ctrFactor: 0.4 }],
  ["/blog/moka-pot-guide", ["moka pot", "how to use a moka pot", "moka pot coffee ratio"], { position: 7.2, daily: 210 }],
  ["/blog/light-vs-dark-roast", ["light vs dark roast", "which roast has more caffeine", "dark roast caffeine"], { position: 9.8, daily: 330, trend: -0.4 }],
  ["/blog/caffeine-in-coffee", ["how much caffeine in coffee", "caffeine in espresso shot", "caffeine per cup"], { position: 14.2, daily: 900 }],
  ["/blog/latte-art-for-beginners", ["latte art", "latte art for beginners", "how to steam milk"], { position: 12.7, daily: 280 }],
  ["/guides/espresso-dialing-in", ["dialing in espresso", "espresso extraction time", "sour espresso fix"], { position: 6.1, daily: 160 }],
  ["/guides/water-for-coffee", ["best water for coffee", "coffee water recipe"], { position: 4.4, daily: 90 }],
  ["/reviews/best-pour-over-kettle", ["best gooseneck kettle", "pour over kettle"], { position: 5.6, daily: 240, trend: 0.25 }],
  ["/reviews/fellow-ode-review", ["fellow ode review", "fellow ode gen 2"], { position: 3.1, daily: 120 }],
  ["/blog/chemex-vs-v60", ["chemex vs v60", "chemex recipe"], { position: 4.9, daily: 140 }],
  ["/blog/old-iced-coffee-post-2021", ["iced coffee recipe", "how to make iced coffee"], { position: 18.5, daily: 160, trend: -0.7 }],
];

// The same queries ranked by a second page: the cannibalization the analysis should catch.
const CANNIBALS: [string, string, number, number][] = [
  ["pour over ratio", "/blog/coffee-grind-size-chart", 0.8, 7.5],
  ["cold brew ratio", "/blog/french-press-ratio", 0.7, 9.1],
  ["best burr grinder", "/reviews/fellow-ode-review", 0.9, 10.2],
  ["iced coffee recipe", "/blog/cold-brew-at-home", 1.4, 9.4],
  ["grind size for pour over", "/blog/pour-over-coffee-guide", 0.9, 6.3],
];

const DEVICES: [string, number, number][] = [
  ["MOBILE", 0.63, 0.4],
  ["DESKTOP", 0.33, -0.6],
  ["TABLET", 0.04, 0.9],
];
// [country, share of impressions, position offset, CTR multiplier]
const COUNTRIES: [string, number, number, number][] = [
  ["usa", 0.46, 0, 1.05],
  ["gbr", 0.12, -0.6, 1.1],
  ["can", 0.09, -0.3, 1.08],
  ["ind", 0.08, 2.1, 0.55],
  ["aus", 0.07, -0.4, 1.02],
  ["deu", 0.05, 3.2, 0.7],
  ["phl", 0.04, 1.5, 0.6],
  ["bra", 0.03, 4.0, 0.5],
  ["nld", 0.03, 1.1, 0.9],
  ["zaf", 0.03, 0.8, 0.85],
];

let PAIRS: Pair[] | undefined;
function pairs(): Pair[] {
  if (PAIRS) return PAIRS;
  const r = rng(42);
  const out: Pair[] = [];
  for (const [path, queries, o = {}] of PAGES) {
    queries.forEach((q, i) => {
      const share = i === 0 ? 0.45 : 0.55 / (queries.length - 1);
      out.push({
        query: q,
        page: ORIGIN + path,
        daily: (o.daily ?? 200) * share * (0.8 + r() * 0.4),
        position: Math.max(1, (o.position ?? 5) + (i === 0 ? 0 : (r() - 0.3) * 4)),
        ctrFactor: (o.ctrFactor ?? 1) * (0.85 + r() * 0.3),
        trend: o.trend ?? (r() - 0.5) * 0.2,
        branded: o.branded ?? false,
      });
    });
  }
  for (const [q, path, rel, position] of CANNIBALS) {
    const base = out.find((p) => p.query === q)!;
    out.push({ ...base, page: ORIGIN + path, daily: base.daily * rel, position, ctrFactor: base.ctrFactor * 0.8 });
  }
  // Real-world mess the tools should handle: Google's jump links to sections of
  // the home page, an http:// duplicate, a tracking-parameter URL, and a page
  // that quietly dropped out of the index a month ago.
  const home = out.find((p) => p.query === "brewguide")!;
  for (const frag of ["#guides", "#reviews", "#newsletter"]) out.push({ ...home, page: ORIGIN + "/" + frag, daily: 4, ctrFactor: 0.02 });
  out.push({ ...home, page: "http://brewguide.coffee/", daily: 0.6 });
  out.push({ ...home, page: ORIGIN + "/?utm_source=newsletter", daily: 0.3 });
  out.push({ query: "espresso vs drip coffee", page: ORIGIN + "/blog/espresso-vs-drip", daily: 30, position: 9, ctrFactor: 1, trend: 0, branded: false, stopDaysAgo: 34 });
  out.push({ query: "espresso vs drip caffeine", page: ORIGIN + "/blog/espresso-vs-drip", daily: 12, position: 11, ctrFactor: 1, trend: 0, branded: false, stopDaysAgo: 34 });
  // A long tail of low-volume queries so totals look like a real site.
  const tails = ["near me", "reddit", "for beginners", "uk", "2026", "without scale", "tips", "vs", "best", "cheap"];
  for (const [path, queries] of PAGES.slice(1)) {
    for (let k = 0; k < 6; k++) {
      out.push({
        query: `${queries[k % queries.length]} ${tails[Math.floor(r() * tails.length)]}`,
        page: ORIGIN + path,
        daily: 2 + r() * 8,
        position: 6 + r() * 30,
        ctrFactor: 0.6 + r() * 0.6,
        trend: (r() - 0.5) * 0.4,
        branded: false,
      });
    }
  }
  const seen = new Set<string>();
  PAIRS = out.filter((p) => {
    const k = p.query + p.page;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return PAIRS;
}

const DAY = 86_400_000;

interface Agg {
  keys: string[];
  clicks: number;
  impressions: number;
  posSum: number;
}

type Filter = { dimension: string; operator: string; expression: string };

function matches(value: string, f: Filter): boolean {
  switch (f.operator) {
    case "equals":
      return value === f.expression;
    case "notEquals":
      return value !== f.expression;
    case "contains":
      return value.toLowerCase().includes(f.expression.toLowerCase());
    case "notContains":
      return !value.toLowerCase().includes(f.expression.toLowerCase());
    case "includingRegex":
      return re2ish(f.expression).test(value);
    case "excludingRegex":
      return !re2ish(f.expression).test(value);
  }
  return true;
}

// Google uses RE2, where (?i) turns on case-insensitivity; JS wants a flag instead.
function re2ish(expr: string): RegExp {
  return expr.startsWith("(?i)") ? new RegExp(expr.slice(4), "i") : new RegExp(expr);
}

function analytics(body: any): { rows: any[] } {
  const dims: string[] = body.dimensions ?? [];
  const filters: Filter[] = body.dimensionFilterGroups?.[0]?.filters ?? [];
  const lists: { dimension: string; values: string[] }[] = body.filterLists ?? [];
  const start = Date.parse(body.startDate + "T00:00:00Z");
  // Like Search Console: finalized data stops two days back, fresh data reaches today.
  const todayUtc = Date.parse(new Date().toISOString().slice(0, 10) + "T00:00:00Z");
  const newest = body.dataState === "all" || body.dataState === "hourly_all" ? todayUtc : todayUtc - 2 * DAY;
  const end = Math.min(Date.parse(body.endDate + "T00:00:00Z"), newest);
  const today = Date.now();
  const typeScale = body.type === "image" ? 0.18 : body.type === "video" ? 0.04 : body.type === "discover" ? 0.3 : body.type && body.type !== "web" ? 0.02 : 1;
  const hourly = dims.includes("hour");
  // Real Search Console hides rare queries; totals without a query breakdown
  // include them, so they come out higher than the sum of query rows.
  const anon = dims.includes("query") || filters.some((f) => f.dimension === "query") ? 1 : 1.22;
  const groups = new Map<string, Agg>();

  const devs = dims.includes("device") || filters.some((f) => f.dimension === "device") || lists.some((l) => l.dimension === "device") ? DEVICES : [["", 1, 0] as [string, number, number]];
  const ctrs = dims.includes("country") || filters.some((f) => f.dimension === "country") || lists.some((l) => l.dimension === "country") ? COUNTRIES : [["", 1, 0, 1] as [string, number, number, number]];

  for (const p of pairs()) {
    const brandedVal = p.branded ? "BRANDED" : "NON_BRANDED";
    const base = { query: p.query, page: p.page, searchAppearance: "WEB_LIGHT_RESULTS", brandedClassification: brandedVal };
    if (!filters.every((f) => !(f.dimension in base) || matches((base as any)[f.dimension], f))) continue;
    for (const [dev, devShare, devPos] of devs) {
      if (dev && !filters.filter((f) => f.dimension === "device").every((f) => matches(dev, f))) continue;
      if (dev && lists.some((l) => l.dimension === "device" && !l.values.includes(dev))) continue;
      for (const [ctry, cShare, cPos, cCtr] of ctrs) {
        if (ctry && !filters.filter((f) => f.dimension === "country").every((f) => matches(ctry, f))) continue;
        if (ctry && lists.some((l) => l.dimension === "country" && !l.values.includes(ctry))) continue;
        for (let t = start; t <= end; t += DAY) {
          if (p.stopDaysAgo !== undefined && (todayUtc - t) / DAY < p.stopDaysAgo) continue;
          const yearsAgo = (today - t) / (365 * DAY);
          const dow = new Date(t).getUTCDay();
          const season = dow === 0 || dow === 6 ? 0.82 : 1.06;
          const wobble = 1 + 0.12 * Math.sin(t / DAY / 9 + p.daily);
          // Planted events for the anomaly finder: a tracking dip and a viral day.
          const daysAgo = Math.round((today - t) / DAY);
          const event = daysAgo === 47 ? 0.45 : daysAgo === 19 && p.page.includes("cold-brew") ? 4 : 1;
          const impr = (anon > 1 ? 1.15 : 1) * p.daily * devShare * cShare * season * wobble * typeScale * Math.max(0.05, 1 - p.trend * yearsAgo) * event;
          // Decaying pages also slip in rankings over time.
          const position = Math.max(1, p.position + devPos + cPos + (p.trend < -0.3 ? -p.trend * yearsAgo * -6 : 0) + 0.4 * Math.sin(t / DAY / 5));
          const clicks = impr * Math.min(0.9, fallbackCtr(position) * p.ctrFactor * cCtr) * anon;
          const hours = hourly ? Array.from({ length: 24 }, (_, h) => h) : [-1];
          for (const h of hours) {
            const hw = h < 0 ? 1 : (0.5 + Math.sin(((h - 6) / 24) * Math.PI * 2) * 0.45 + 0.5) / 24;
            const values: Record<string, string> = {
              ...base,
              device: dev,
              country: ctry,
              date: new Date(t).toISOString().slice(0, 10),
              hour: h < 0 ? "" : `${new Date(t).toISOString().slice(0, 10)}T${String(h).padStart(2, "0")}:00:00-08:00`,
            };
            const keys = dims.map((d) => values[d]);
            const k = keys.join("\u0000");
            const g = groups.get(k) ?? { keys, clicks: 0, impressions: 0, posSum: 0 };
            g.impressions += impr * hw;
            g.clicks += clicks * hw;
            g.posSum += position * impr * hw;
            groups.set(k, g);
          }
        }
      }
    }
  }
  const rows = [...groups.values()]
    .map((g) => {
      const impressions = Math.round(g.impressions);
      const clicks = Math.round(g.clicks);
      return { keys: g.keys, clicks, impressions, ctr: impressions ? clicks / impressions : 0, position: g.impressions ? g.posSum / g.impressions : 0 };
    })
    .filter((r) => r.impressions > 0)
    .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions);
  const startRow = body.startRow ?? 0;
  return { rows: rows.slice(startRow, startRow + (body.rowLimit ?? 1000)) };
}

function inspect(url: string) {
  const path = url.replace(ORIGIN, "");
  const known = PAGES.find(([p]) => p === path);
  const lastCrawl = new Date(Date.now() - 4 * DAY).toISOString();
  if (path === "/blog/espresso-vs-drip") {
    return { verdict: "NEUTRAL", coverageState: "Crawled - currently not indexed", robotsTxtState: "ALLOWED", indexingState: "INDEXING_ALLOWED", lastCrawlTime: new Date(Date.now() - 36 * DAY).toISOString(), pageFetchState: "SUCCESSFUL", googleCanonical: url, userCanonical: url };
  }
  if (path.includes("old-iced-coffee")) {
    return {
      verdict: "NEUTRAL",
      coverageState: "Crawled - currently not indexed",
      robotsTxtState: "ALLOWED",
      indexingState: "INDEXING_ALLOWED",
      lastCrawlTime: lastCrawl,
      pageFetchState: "SUCCESSFUL",
      googleCanonical: url,
      userCanonical: url,
    };
  }
  if (path === "/reviews/fellow-ode-review") {
    return {
      verdict: "PASS",
      coverageState: "Submitted and indexed",
      robotsTxtState: "ALLOWED",
      indexingState: "INDEXING_ALLOWED",
      lastCrawlTime: lastCrawl,
      pageFetchState: "SUCCESSFUL",
      googleCanonical: ORIGIN + "/reviews/best-coffee-grinder",
      userCanonical: url,
    };
  }
  if (!known) return { noRich: true, verdict: "NEUTRAL", coverageState: "URL is unknown to Google", robotsTxtState: "ROBOTS_TXT_STATE_UNSPECIFIED", indexingState: "INDEXING_STATE_UNSPECIFIED", pageFetchState: "PAGE_FETCH_STATE_UNSPECIFIED" };
  return { verdict: "PASS", coverageState: "Submitted and indexed", robotsTxtState: "ALLOWED", indexingState: "INDEXING_ALLOWED", lastCrawlTime: lastCrawl, pageFetchState: "SUCCESSFUL", googleCanonical: url, userCanonical: url, sitemap: [ORIGIN + "/sitemap.xml"] };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

export function demoSitemapXml(): string {
  const urls = [...PAGES.map(([p]) => ORIGIN + p), ORIGIN + "/blog/espresso-vs-drip", ORIGIN + "/blog/turkish-coffee-guide", ORIGIN + "/blog/coffee-storage-tips"];
  return `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map((u) => `<url><loc>${u}</loc></url>`).join("")}</urlset>`;
}

export const demoFetch: typeof fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const body = init?.body ? JSON.parse(String(init.body)) : {};
  const p = decodeURIComponent(url.pathname);

  if (url.hostname === "status.search.google.com") return json(DEMO_UPDATES);
  if (url.href === ORIGIN + "/sitemap.xml") return new Response(demoSitemapXml(), { headers: { "content-type": "application/xml" } });
  if (p.endsWith("/webmasters/v3/sites"))
    return json({ siteEntry: [{ siteUrl: DEMO_SITE, permissionLevel: "siteOwner" }, { siteUrl: "https://shop.brewguide.coffee/", permissionLevel: "siteFullUser" }] });
  if (p.endsWith("/searchAnalytics/query")) {
    if (!p.includes(DEMO_SITE)) return json({ rows: [] });
    return json(analytics(body));
  }
  if (p.endsWith("/urlInspection/index:inspect")) {
    const { noRich, ...status } = inspect(body.inspectionUrl) as Record<string, unknown>;
    const rich = noRich ? undefined : body.inspectionUrl.includes("/reviews/")
      ? { verdict: "FAIL", detectedItems: [{ richResultType: "Review snippets", items: [{ name: "Review", issues: [{ issueMessage: "Missing field \"itemReviewed\"", severity: "ERROR" }] }] }] }
      : { verdict: "PASS", detectedItems: [{ richResultType: "Breadcrumbs", items: [{ name: "Unnamed item" }] }] };
    return json({ inspectionResult: { inspectionResultLink: `https://search.google.com/search-console/inspect?resource_id=${encodeURIComponent(DEMO_SITE)}&id=${encodeURIComponent(body.inspectionUrl)}`, indexStatusResult: status, mobileUsabilityResult: { verdict: "PASS" }, richResultsResult: rich } });
  }
  if (p.endsWith("/sitemaps")) {
    return json({
      sitemap: [
        { path: ORIGIN + "/sitemap.xml", lastSubmitted: "2026-10-02T10:00:00Z", lastDownloaded: new Date(Date.now() - 2 * DAY).toISOString(), isPending: false, isSitemapsIndex: false, type: "sitemap", warnings: "0", errors: "0", contents: [{ type: "web", submitted: "21", indexed: "0" }] },
        { path: ORIGIN + "/old-sitemap.xml", lastSubmitted: "2023-01-12T10:00:00Z", lastDownloaded: "2025-03-01T10:00:00Z", isPending: false, isSitemapsIndex: false, type: "sitemap", warnings: "0", errors: "3", contents: [{ type: "web", submitted: "40", indexed: "0" }] },
      ],
    });
  }
  if (p.includes("/sitemaps/")) return json({});
  if (url.hostname === "www.googleapis.com" && p.includes("/pagespeedonline/")) {
    const target = url.searchParams.get("url") ?? "";
    const slow = target.includes("/reviews/");
    const mobile = url.searchParams.get("strategy") !== "desktop";
    const m = (v: number, good: number, poor: number) => ({ percentile: v, category: v <= good ? "FAST" : v <= poor ? "AVERAGE" : "SLOW" });
    const field = {
      overall_category: slow ? "SLOW" : "FAST",
      metrics: {
        LARGEST_CONTENTFUL_PAINT_MS: m(slow ? (mobile ? 4300 : 2900) : 1900, 2500, 4000),
        INTERACTION_TO_NEXT_PAINT: m(slow ? 310 : 140, 200, 500),
        CUMULATIVE_LAYOUT_SHIFT_SCORE: m(slow ? 18 : 3, 10, 25),
        FIRST_CONTENTFUL_PAINT_MS: m(slow ? 2400 : 1100, 1800, 3000),
        EXPERIMENTAL_TIME_TO_FIRST_BYTE: m(slow ? 1300 : 420, 800, 1800),
      },
    };
    return json({
      loadingExperience: field,
      originLoadingExperience: field,
      lighthouseResult: {
        categories: { performance: { score: slow ? (mobile ? 0.41 : 0.68) : 0.93 } },
        audits: {
          "largest-contentful-paint": { displayValue: slow ? "5.1 s" : "1.8 s" },
          "cumulative-layout-shift": { displayValue: slow ? "0.21" : "0.02" },
          "total-blocking-time": { displayValue: slow ? "640 ms" : "90 ms" },
          "first-contentful-paint": { displayValue: slow ? "2.6 s" : "1.0 s" },
          "speed-index": { displayValue: slow ? "5.9 s" : "2.1 s" },
          ...(slow
            ? {
                "uses-optimized-images": { title: "Efficiently encode images", score: 0.2, details: { type: "opportunity", overallSavingsMs: 1650 } },
                "render-blocking-resources": { title: "Eliminate render-blocking resources", score: 0.3, details: { type: "opportunity", overallSavingsMs: 980 } },
                "unused-javascript": { title: "Reduce unused JavaScript", score: 0.4, details: { type: "opportunity", overallSavingsMs: 720 } },
              }
            : {}),
        },
      },
    });
  }
  return json({ error: { message: `Demo mode does not implement ${p}` } }, 404);
};
