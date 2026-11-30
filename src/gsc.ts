import { resolveRange, type DateRange } from "./dates.js";

export type Dimension = "query" | "page" | "country" | "device" | "date" | "hour" | "searchAppearance" | "brandedClassification";
export type SearchType = "web" | "image" | "video" | "news" | "discover" | "googleNews" | "webMultimodal";

export interface Filter {
  dimension: Exclude<Dimension, "date" | "hour">;
  operator: "equals" | "notEquals" | "contains" | "notContains" | "includingRegex" | "excludingRegex";
  expression: string;
}

export interface QueryOptions extends DateRange {
  dimensions?: Dimension[];
  filters?: Filter[];
  type?: SearchType;
  aggregationType?: "auto" | "byPage" | "byProperty";
  dataState?: "final" | "all" | "hourly_all";
  /** Match any of several countries or devices. */
  filterLists?: { dimension: "country" | "device"; values: string[] }[];
  maxRows?: number;
  /** Keep page#fragment jump-link rows instead of folding them out. */
  keepJumpLinks?: boolean;
}

export interface QueryResult {
  rows: Row[];
  /** True when Google had more rows than maxRows allowed us to fetch. */
  truncated: boolean;
  /** Jump-link URLs (page#section) folded out of page results, if any. */
  jumpLinks?: JumpLinks;
}

export interface JumpLinks {
  urls: number;
  clicks: number;
  impressions: number;
  examples: string[];
}

/**
 * Google lists jump links (example.com/#pricing) as separate pages. They are
 * the same document, and counting them again double-counts impressions and
 * fakes cannibalization, so page results leave them out and report them once.
 */
export function splitJumpLinks(rows: Row[], pageIndex: number): { rows: Row[]; jumpLinks?: JumpLinks } {
  const kept: Row[] = [];
  const jump: JumpLinks = { urls: 0, clicks: 0, impressions: 0, examples: [] };
  const seen = new Set<string>();
  for (const r of rows) {
    const page = r.keys[pageIndex];
    const hash = page?.indexOf("#") ?? -1;
    if (hash < 0) {
      kept.push(r);
      continue;
    }
    jump.clicks += r.clicks;
    jump.impressions += r.impressions;
    if (!seen.has(page)) {
      seen.add(page);
      jump.urls++;
      if (jump.examples.length < 5) jump.examples.push(page.slice(hash));
    }
  }
  return { rows: kept, jumpLinks: jump.urls ? jump : undefined };
}

export interface Row {
  keys: string[];
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

export interface Site {
  siteUrl: string;
  permissionLevel: string;
  /** Which saved account serves this property, when several are connected. */
  account?: string;
}

export interface HeaderProvider {
  headers(): Promise<Headers>;
}

export class GscError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const V3 = "https://www.googleapis.com/webmasters/v3";
const V1 = "https://searchconsole.googleapis.com/v1";
const PAGE = 25_000;

export interface Account {
  name: string;
  auth: HeaderProvider;
}

/** Supplies every signed-in Google account, so properties from all of them can be used at once. */
export interface AccountSource {
  accounts(): Promise<Account[]>;
}

const PERMISSION_RANK: Record<string, number> = { siteOwner: 4, siteFullUser: 3, siteRestrictedUser: 2, siteUnverifiedUser: 0 };
const CACHE_TTL = 10 * 60_000;
const CACHE_MAX = 300;

export class GscClient {
  private sitesCache?: { at: number; sites: Site[] };
  private siteAuth = new Map<string, HeaderProvider>();
  private cache = new Map<string, { at: number; value: Promise<unknown> }>();
  private source: AccountSource;

  constructor(
    auth: HeaderProvider | AccountSource,
    readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.source = "accounts" in auth ? auth : { accounts: async () => [{ name: "default", auth }] };
  }

  private async authFor(siteUrl?: string): Promise<HeaderProvider> {
    if (siteUrl) {
      if (!this.siteAuth.size) await this.listSites().catch(() => {});
      const a = this.siteAuth.get(siteUrl);
      if (a) return a;
    }
    const [first] = await this.source.accounts();
    return first.auth;
  }

  private async request<T>(method: string, url: string, body?: unknown, opts: { siteUrl?: string; auth?: HeaderProvider; cache?: boolean } = {}): Promise<T> {
    const auth = opts.auth ?? (await this.authFor(opts.siteUrl));
    if (opts.cache) {
      // Identical analytics requests are common when one prompt chains several
      // tools; reusing them saves Google quota and makes follow-ups instant.
      const key = `${method} ${url} ${JSON.stringify(body)} ${opts.siteUrl ?? ""}`;
      const hit = this.cache.get(key);
      if (hit && Date.now() - hit.at < CACHE_TTL) return hit.value as Promise<T>;
      const value = this.send<T>(method, url, body, auth);
      this.cache.set(key, { at: Date.now(), value });
      value.catch(() => this.cache.delete(key));
      if (this.cache.size > CACHE_MAX) this.cache.delete(this.cache.keys().next().value!);
      return value;
    }
    return this.send<T>(method, url, body, auth);
  }

  private async send<T>(method: string, url: string, body: unknown, auth: HeaderProvider): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const headers = await auth.headers();
      if (body !== undefined) headers.set("content-type", "application/json");
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(60_000),
        });
      } catch (e) {
        if (attempt < 2) {
          await sleep(500 * 2 ** attempt);
          continue;
        }
        throw new GscError(`Could not reach Google (${(e as Error).message}). Check the internet connection and retry.`, 0);
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 3) {
        await sleep(Number(res.headers.get("retry-after")) * 1000 || 600 * 2 ** attempt);
        continue;
      }
      const text = await res.text();
      if (!res.ok) {
        let msg = text;
        try {
          msg = JSON.parse(text)?.error?.message ?? text;
        } catch {}
        throw new GscError(explain(res.status, msg), res.status);
      }
      return (text ? JSON.parse(text) : {}) as T;
    }
  }

  clearCache() {
    this.cache.clear();
    this.freshCache.clear();
    this.sitesCache = undefined;
  }

  /** Properties across every connected account. Each property is served by the account with the most access to it. */
  async listSites(force = false): Promise<Site[]> {
    if (!force && this.sitesCache && Date.now() - this.sitesCache.at < 300_000) return this.sitesCache.sites;
    const accounts = await this.source.accounts();
    const results = await Promise.allSettled(accounts.map((a) => this.send<{ siteEntry?: Site[] }>("GET", `${V3}/sites`, undefined, a.auth)));
    const best = new Map<string, Site & { auth: HeaderProvider }>();
    results.forEach((r, i) => {
      if (r.status !== "fulfilled") return;
      for (const s of r.value.siteEntry ?? []) {
        const cur = best.get(s.siteUrl);
        if (!cur || (PERMISSION_RANK[s.permissionLevel] ?? 1) > (PERMISSION_RANK[cur.permissionLevel] ?? 1)) {
          best.set(s.siteUrl, { ...s, account: accounts.length > 1 ? accounts[i].name : undefined, auth: accounts[i].auth });
        }
      }
    });
    const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (!best.size && failed) throw failed.reason;
    this.siteAuth = new Map([...best.values()].map((s) => [s.siteUrl, s.auth]));
    // GSC_ALLOWED_SITES limits which properties the assistant can see at all.
    const allowed = (process.env.GSC_ALLOWED_SITES ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    const sites = [...best.values()]
      .map(({ auth: _auth, ...s }) => s)
      .filter((s) => !allowed.length || allowed.some((a) => s.siteUrl === a || bareHost(s.siteUrl) === bareHost(a)))
      .sort((a, b) => a.siteUrl.localeCompare(b.siteUrl));
    this.sitesCache = { at: Date.now(), sites };
    return sites;
  }

  // Accepts "example.com", "https://example.com/blog/post", or an exact
  // property and returns the property the user actually has access to.
  // Resolution is deterministic: exact match, then the URL-prefix property
  // that most specifically contains the URL, then the covering domain property.
  async resolveSite(input?: string): Promise<string> {
    const sites = (await this.listSites()).filter((s) => s.permissionLevel !== "siteUnverifiedUser");
    const wanted = input?.trim() || process.env.GSC_DEFAULT_SITE;
    const names = () => sites.map((s) => s.siteUrl).join(", ") || "none";
    if (!wanted) {
      if (sites.length === 1) return sites[0].siteUrl;
      throw new Error(`Which site? This account has ${sites.length} properties: ${names()}. Pass one as "site".`);
    }
    const exact = sites.find((s) => s.siteUrl === wanted || s.siteUrl === wanted + "/");
    if (exact) return exact.siteUrl;

    const asUrl = /^https?:\/\//i.test(wanted) ? wanted : null;
    const host = bareHost(wanted);
    if (asUrl) {
      const prefix = sites
        .filter((s) => !s.siteUrl.startsWith("sc-domain:") && asUrl.toLowerCase().startsWith(s.siteUrl.toLowerCase()))
        .sort((a, b) => b.siteUrl.length - a.siteUrl.length)[0];
      if (prefix) return prefix.siteUrl;
    }
    // Domain properties cover every protocol and subdomain, so they win next.
    const domain = sites
      .filter((s) => s.siteUrl.startsWith("sc-domain:"))
      .filter((s) => host === bareHost(s.siteUrl) || host.endsWith("." + bareHost(s.siteUrl)))
      .sort((a, b) => b.siteUrl.length - a.siteUrl.length)[0];
    if (domain) return domain.siteUrl;
    const sameHost = sites.filter((s) => bareHost(s.siteUrl) === host && new URL(s.siteUrl).pathname === "/");
    if (sameHost.length) {
      return (sameHost.find((s) => s.siteUrl.startsWith("https://www.")) ?? sameHost.find((s) => s.siteUrl.startsWith("https://")) ?? sameHost[0]).siteUrl;
    }
    throw new Error(`No Search Console property matches "${wanted}". This account has: ${names()}`);
  }

  async query(siteUrl: string, opts: QueryOptions): Promise<Row[]> {
    return (await this.queryAll(siteUrl, opts)).rows;
  }

  async queryAll(siteUrl: string, opts: QueryOptions): Promise<QueryResult> {
    const max = opts.maxRows ?? 1000;
    const rows: Row[] = [];
    let truncated = false;
    const dims = opts.dimensions ?? [];
    for (let startRow = 0; rows.length < max; startRow += PAGE) {
      // Ask for one extra row on the last page so we can tell the caller
      // whether the result was cut off, instead of silently truncating.
      const want = max - rows.length;
      const rowLimit = Math.min(PAGE, want + (want < PAGE ? 1 : 0));
      const body: Record<string, unknown> = {
        startDate: opts.startDate,
        endDate: opts.endDate,
        dimensions: dims,
        type: opts.type ?? "web",
        dataState: opts.dataState ?? (dims.includes("hour") ? "hourly_all" : "final"),
        rowLimit,
        startRow,
      };
      if (opts.aggregationType) body.aggregationType = opts.aggregationType;
      if (opts.filters?.length) body.dimensionFilterGroups = [{ groupType: "and", filters: opts.filters }];
      if (opts.filterLists?.length) body.filterLists = opts.filterLists;
      const data = await this.request<{ rows?: Row[] }>("POST", `${V3}/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`, body, { siteUrl, cache: true });
      const page = (data.rows ?? []).map((r) => ({ ...r, keys: r.keys ?? [] }));
      if (page.length > want) {
        rows.push(...page.slice(0, want));
        truncated = true;
        break;
      }
      rows.push(...page);
      if (page.length < rowLimit) break;
      if (rows.length >= max) {
        // A full final page might be the exact end of the data; ask for one more row to know.
        const probe = await this.request<{ rows?: Row[] }>("POST", `${V3}/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`, { ...body, rowLimit: 1, startRow: startRow + page.length }, { siteUrl, cache: true });
        truncated = (probe.rows ?? []).length > 0;
      }
    }
    const pageIndex = dims.indexOf("page");
    if (pageIndex >= 0 && !opts.keepJumpLinks) return { ...splitJumpLinks(rows, pageIndex), truncated };
    return { rows, truncated };
  }

  private freshCache = new Map<string, { at: number; value: Promise<{ latest?: string; latestFinal?: string }> }>();

  /** The newest day with any data, and the newest finalized day, cached for an hour. */
  freshness(siteUrl: string): Promise<{ latest?: string; latestFinal?: string }> {
    const hit = this.freshCache.get(siteUrl);
    if (hit && Date.now() - hit.at < 3_600_000) return hit.value;
    const end = new Date().toISOString().slice(0, 10);
    const start = new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10);
    const value = Promise.all(
      (["all", "final"] as const).map((dataState) => this.query(siteUrl, { startDate: start, endDate: end, dimensions: ["date"], dataState, maxRows: 20 })),
    ).then(([all, fin]) => {
      const last = (rows: Row[]) => rows.map((r) => r.keys[0]).sort().pop();
      return { latest: last(all), latestFinal: last(fin) };
    });
    value.catch(() => this.freshCache.delete(siteUrl));
    this.freshCache.set(siteUrl, { at: Date.now(), value });
    return value;
  }

  /** Resolves a preset or custom range so presets end on the newest finalized day this site actually has. */
  async range(siteUrl: string, opts: { range?: string; startDate?: string; endDate?: string; fresh?: boolean }): Promise<DateRange> {
    const custom = opts.startDate || opts.endDate || opts.range?.includes("..");
    const latestFinal = custom || opts.fresh ? undefined : (await this.freshness(siteUrl).catch(() => ({}) as { latestFinal?: string })).latestFinal;
    return resolveRange(opts, new Date(), latestFinal);
  }

  async totals(siteUrl: string, opts: Omit<QueryOptions, "dimensions" | "maxRows">): Promise<Row> {
    const [row] = await this.query(siteUrl, { ...opts, dimensions: [], maxRows: 1 });
    return row ?? { keys: [], clicks: 0, impressions: 0, ctr: 0, position: 0 };
  }

  inspect(siteUrl: string, inspectionUrl: string, languageCode = "en-US") {
    return this.request<{ inspectionResult: InspectionResult }>("POST", `${V1}/urlInspection/index:inspect`, { inspectionUrl, siteUrl, languageCode }, { siteUrl });
  }

  async listSitemaps(siteUrl: string): Promise<Sitemap[]> {
    const data = await this.request<{ sitemap?: Sitemap[] }>("GET", `${V3}/sites/${encodeURIComponent(siteUrl)}/sitemaps`, undefined, { siteUrl });
    return data.sitemap ?? [];
  }

  submitSitemap(siteUrl: string, feedpath: string) {
    return this.request("PUT", `${V3}/sites/${encodeURIComponent(siteUrl)}/sitemaps/${encodeURIComponent(feedpath)}`, undefined, { siteUrl });
  }

  deleteSitemap(siteUrl: string, feedpath: string) {
    return this.request("DELETE", `${V3}/sites/${encodeURIComponent(siteUrl)}/sitemaps/${encodeURIComponent(feedpath)}`, undefined, { siteUrl });
  }

  async addSite(siteUrl: string, account?: string) {
    const accounts = await this.source.accounts();
    const auth = (account && accounts.find((a) => a.name === account)?.auth) || accounts[0].auth;
    await this.request("PUT", `${V3}/sites/${encodeURIComponent(siteUrl)}`, undefined, { auth });
    this.sitesCache = undefined;
  }

  async deleteSite(siteUrl: string) {
    await this.request("DELETE", `${V3}/sites/${encodeURIComponent(siteUrl)}`, undefined, { siteUrl });
    this.sitesCache = undefined;
  }

  /** Google Indexing API. Officially only for JobPosting and BroadcastEvent pages. */
  async requestIndexing(siteUrl: string, url: string, type: "URL_UPDATED" | "URL_DELETED") {
    return this.request<{ urlNotificationMetadata?: unknown }>("POST", "https://indexing.googleapis.com/v3/urlNotifications:publish", { url, type }, { siteUrl });
  }

  /** Lighthouse lab score plus real-user Core Web Vitals (CrUX) from the PageSpeed Insights API. */
  async pageSpeed(url: string, strategy: "mobile" | "desktop"): Promise<PageSpeed> {
    const base = `https://www.googleapis.com/pagespeedonline/v5/runPagespeed?url=${encodeURIComponent(url)}&strategy=${strategy}&category=performance`;
    const key = process.env.GSC_PAGESPEED_KEY || process.env.GOOGLE_API_KEY;
    const attempt = async (u: string, headers?: Headers) => {
      const res = await this.fetchImpl(u, { headers, signal: AbortSignal.timeout(90_000) });
      const data = (await res.json().catch(() => ({}))) as any;
      return { ok: res.ok, status: res.status, data };
    };
    let r = key ? await attempt(`${base}&key=${encodeURIComponent(key)}`) : await attempt(base, await (await this.authFor(url)).headers().catch(() => undefined));
    if (!r.ok && !key) r = await attempt(base);
    if (!r.ok) {
      const msg = r.data?.error?.message ?? `HTTP ${r.status}`;
      throw new Error(
        /quota/i.test(msg)
          ? `PageSpeed Insights quota is used up (${msg}). Get a free API key at https://developers.google.com/speed/docs/insights/v5/get-started and set GOOGLE_API_KEY in the MCP config.`
          : `PageSpeed Insights failed: ${msg}`,
      );
    }
    const d = r.data;
    const metric = (m: any) => (m ? { p75: m.percentile, category: m.category } : undefined);
    const field = (le: any) =>
      le?.metrics
        ? {
            lcp: metric(le.metrics.LARGEST_CONTENTFUL_PAINT_MS),
            inp: metric(le.metrics.INTERACTION_TO_NEXT_PAINT),
            cls: metric(le.metrics.CUMULATIVE_LAYOUT_SHIFT_SCORE),
            fcp: metric(le.metrics.FIRST_CONTENTFUL_PAINT_MS),
            ttfb: metric(le.metrics.EXPERIMENTAL_TIME_TO_FIRST_BYTE),
            overall: le.overall_category,
            originFallback: !!le.origin_fallback,
          }
        : undefined;
    const audits = d.lighthouseResult?.audits ?? {};
    const lab = (id: string) => audits[id]?.displayValue as string | undefined;
    const opportunities = Object.values(audits as Record<string, any>)
      .filter((a) => a?.details?.type === "opportunity" && typeof a.score === "number" && a.score < 0.9)
      .sort((a, b) => (b.details.overallSavingsMs ?? 0) - (a.details.overallSavingsMs ?? 0))
      .slice(0, 6)
      .map((a) => ({ title: a.title as string, savingsMs: Math.round(a.details.overallSavingsMs ?? 0) }));
    return {
      url,
      strategy,
      score: d.lighthouseResult?.categories?.performance?.score,
      field: field(d.loadingExperience),
      origin: field(d.originLoadingExperience),
      lab: { lcp: lab("largest-contentful-paint"), cls: lab("cumulative-layout-shift"), tbt: lab("total-blocking-time"), fcp: lab("first-contentful-paint"), si: lab("speed-index") },
      opportunities,
    };
  }

  /** Downloads a sitemap (following one level of sitemap index) and returns its URLs. */
  async sitemapUrls(sitemapUrl: string, limit = 5000): Promise<string[]> {
    const out: string[] = [];
    const visit = async (url: string, depth: number) => {
      if (out.length >= limit) return;
      const res = await this.fetchImpl(url, { headers: { "user-agent": "gsc-mcp (+https://github.com/xevrion/gsc-mcp)" } });
      if (!res.ok) throw new Error(`Could not download sitemap ${url}: HTTP ${res.status}`);
      const xml = await res.text();
      const locs = [...xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?\s*<\/loc>/gis)].map((m) => decodeXml(m[1].trim()));
      if (/<sitemapindex/i.test(xml)) {
        if (depth > 0) return;
        for (const child of locs.slice(0, 20)) await visit(child, depth + 1);
      } else {
        out.push(...locs.slice(0, limit - out.length));
      }
    };
    await visit(sitemapUrl, 0);
    return out;
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function decodeXml(s: string): string {
  return s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'");
}

export interface CwvMetric {
  p75: number;
  category: string;
}

export interface PageSpeed {
  url: string;
  strategy: string;
  score?: number;
  field?: { lcp?: CwvMetric; inp?: CwvMetric; cls?: CwvMetric; fcp?: CwvMetric; ttfb?: CwvMetric; overall?: string; originFallback: boolean };
  origin?: PageSpeed["field"];
  lab: Record<string, string | undefined>;
  opportunities: { title: string; savingsMs: number }[];
}

export interface Sitemap {
  path: string;
  lastSubmitted?: string;
  lastDownloaded?: string;
  isPending?: boolean;
  isSitemapsIndex?: boolean;
  type?: string;
  warnings?: string;
  errors?: string;
  contents?: { type: string; submitted?: string; indexed?: string }[];
}

export interface InspectionResult {
  inspectionResultLink?: string;
  indexStatusResult?: {
    verdict?: string;
    coverageState?: string;
    robotsTxtState?: string;
    indexingState?: string;
    lastCrawlTime?: string;
    pageFetchState?: string;
    googleCanonical?: string;
    userCanonical?: string;
    crawledAs?: string;
    sitemap?: string[];
    referringUrls?: string[];
  };
  mobileUsabilityResult?: { verdict?: string; issues?: { message?: string }[] };
  richResultsResult?: { verdict?: string; detectedItems?: { richResultType?: string; items?: { issues?: { issueMessage?: string; severity?: string }[] }[] }[] };
}

export function bareHost(s: string): string {
  return s
    .replace(/^sc-domain:/, "")
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/^www\./, "")
    .toLowerCase();
}

function explain(status: number, msg: string): string {
  if (status === 401) return `Google rejected the credentials (401): ${msg}. Run \`npx @xevrion/gsc-mcp auth\` again.`;
  if (status === 403)
    return `Permission denied (403): ${msg}. Check that this account (or the service account email) is added as a user on the property in Search Console > Settings > Users and permissions, and that the Search Console API is enabled in your Google Cloud project.`;
  if (status === 429) return `Rate limited by Google (429): ${msg}. Wait a minute and retry.`;
  return `Search Console API error ${status}: ${msg}`;
}
