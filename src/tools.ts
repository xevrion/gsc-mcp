import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { GscClient, type Dimension, type Filter, type Row, type InspectionResult } from "./gsc.js";
import { resolveRange, previousPeriod, yearAgo, parse, fmt, daysBetween, type DateRange } from "./dates.js";
import {
  anomalies,
  brandTypos,
  classifyQuery,
  clusterQueries,
  isConversational,
  updateImpact,
  attributeChanges,
  buildCtrCurve,
  cannibalization,
  changePoint,
  compareRows,
  contentDecay,
  lowCtr,
  rollup,
  sectionOf,
  strikingDistance,
} from "./analysis.js";
import { delta, int, pct, pos, signed, signedPct, table } from "./format.js";
import { NotConfiguredError, findClient, readStore, profileName, startLogin, SETUP_STEPS, type LazyAuth } from "./auth.js";
import { googleUpdates } from "./updates.js";

const DIMENSIONS = ["query", "page", "country", "device", "date", "hour", "searchAppearance", "brandedClassification"] as const;
const FILTER_DIMS = ["query", "page", "country", "device", "searchAppearance", "brandedClassification"] as const;
const TYPES = ["web", "image", "video", "news", "discover", "googleNews", "webMultimodal"] as const;
const OPERATORS = ["equals", "notEquals", "contains", "notContains", "includingRegex", "excludingRegex"] as const;

/** Some clients send arrays as JSON strings; accept both. */
function list<T extends z.ZodTypeAny>(item: T) {
  return z.preprocess((v) => {
    if (typeof v !== "string") return v;
    try {
      const parsed = JSON.parse(v);
      return Array.isArray(parsed) ? parsed : [v];
    } catch {
      return v.split(",").map((s) => s.trim()).filter(Boolean);
    }
  }, z.array(item));
}

const site = z.string().optional().describe('"example.com" or any URL on it; optional with one property');
const range = z.string().optional().describe('last7d, last28d (default), last3m, last6m, last12m, last16m, or "2026-01-01..2026-01-31"');
const type = z.enum(TYPES).optional().describe("Default web");
const filterSpec = z.string().optional().describe('e.g. "page contains /blog/; country equals usa". Ops: equals, notEquals, contains, notContains, includingRegex, excludingRegex');
const filters = list(
  z.object({
    dimension: z.enum(FILTER_DIMS),
    operator: z.enum(OPERATORS).default("contains"),
    expression: z.string(),
  }),
)
  .optional()
  .describe("Structured form of filter, ANDed. Countries ISO alpha-3 lowercase, devices DESKTOP/MOBILE/TABLET, regex is RE2.");
const brand = z.string().optional().describe('Regex for branded queries to leave out, e.g. "acme|acme ?corp"');
const limit = (d: number, max = 500) => z.number().int().min(1).max(max).default(d).describe("Maximum rows to return");

type Text = { content: { type: "text"; text: string }[]; isError?: boolean };
type Extra = { _meta?: { progressToken?: string | number }; sendNotification: (n: any) => Promise<void> };

function wrap<A>(fn: (args: A, extra: Extra) => Promise<string>) {
  return async (args: A, extra: Extra): Promise<Text> => {
    try {
      return { content: [{ type: "text", text: await fn(args, extra) }] };
    } catch (e) {
      const msg = e instanceof NotConfiguredError ? `${e.message}\n\nTip: call the connect_account tool to sign in from here.` : `Error: ${(e as Error).message}`;
      return { content: [{ type: "text", text: msg }], isError: true };
    }
  };
}

function header(siteUrl: string, r: DateRange, extra = ""): string {
  return `**${siteUrl}** · ${r.startDate} to ${r.endDate}${extra ? ` · ${extra}` : ""}`;
}

const OP_ALIASES: Record<string, Filter["operator"]> = {
  "=": "equals", "==": "equals", is: "equals", "!=": "notEquals", "~": "contains", has: "contains", "!~": "notContains",
  regex: "includingRegex", matches: "includingRegex", "!regex": "excludingRegex",
};

/** Parses "page contains /blog/; country equals usa" into API filters. */
export function parseFilter(spec?: string): Filter[] {
  if (!spec?.trim()) return [];
  return spec
    .split(/\s*;\s*|\s+and\s+/i)
    .filter(Boolean)
    .map((part) => {
      const m = part.trim().match(/^(\w+)\s+(\S+)\s+(.+)$/);
      const dim = m && FILTER_DIMS.find((d) => d.toLowerCase() === m[1].toLowerCase());
      const op = m && (OPERATORS.find((o) => o.toLowerCase() === m[2].toLowerCase()) ?? OP_ALIASES[m[2].toLowerCase()]);
      if (!m || !dim || !op) throw new Error(`Could not read filter "${part}". Write it like "page contains /blog/" (dimension, operator, value).`);
      let expression = m[3].trim().replace(/^["']|["']$/g, "");
      if (dim === "country") expression = expression.toLowerCase();
      if (dim === "device") expression = expression.toUpperCase();
      return { dimension: dim as Filter["dimension"], operator: op, expression };
    });
}

function filtersOf(a: { filter?: string; filters?: unknown }): Filter[] {
  return [...((a.filters as Filter[] | undefined) ?? []), ...parseFilter(a.filter)];
}

/** Monday of the week a YYYY-MM-DD date falls in. */
function weekStart(date: string): string {
  const d = parse(date);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return fmt(d);
}

/** From a date to the newest final day, compared later with the same number of days before it. */
async function sinceRange(gsc: GscClient, siteUrl: string, since: string): Promise<DateRange> {
  parse(since);
  const { endDate } = await gsc.range(siteUrl, { range: "last7d" });
  if (since > endDate) throw new Error(`No finalized data after ${since} yet; the newest final day is ${endDate}.`);
  return { startDate: since, endDate };
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

/** The domain's main word ("acme" for sc-domain:acme.co.uk), the cheapest decent guess at a brand. */
export function defaultBrand(siteUrl: string): string {
  const host = siteUrl.replace(/^sc-domain:|^https?:\/\/(www\.)?/, "").split("/")[0];
  const parts = host.split(".");
  const name = parts.length > 2 && parts.at(-2)!.length <= 3 ? parts.at(-3)! : parts.at(-2) ?? parts[0];
  // Allow a space or hyphen between any letters: people search "break scale" for breakscale.
  return [...name.toLowerCase().replace(/[^a-z0-9]/g, "")].join("[ -]?");
}

export function jumpLinkNote(j?: { urls: number; clicks: number; impressions: number; examples: string[] }): string {
  if (!j) return "";
  return `_${j.urls} jump-link URL${j.urls === 1 ? "" : "s"} (${j.examples.join(", ")}${j.urls > j.examples.length ? ", ..." : ""}) left out: Google lists links to sections of a page separately, but they are the same page. ${int(j.clicks)} clicks, ${int(j.impressions)} impressions between them._`;
}

/** Flags http:// copies of https pages and URLs that only differ by a query string: fixable duplicates. */
export function duplicateUrlNote(rows: Row[]): string {
  const pages = new Set(rows.map((r) => r.keys[0]));
  const http = rows.filter((r) => r.keys[0].startsWith("http://") && pages.has("https://" + r.keys[0].slice(7))).map((r) => r.keys[0]);
  const params = rows.filter((r) => r.keys[0].includes("?") && pages.has(r.keys[0].split("?")[0])).map((r) => r.keys[0]);
  const swapWww = (u: string) => (u.includes("://www.") ? u.replace("://www.", "://") : u.replace("://", "://www."));
  const www = rows.filter((r) => /^https?:\/\/www\./.test(r.keys[0]) && pages.has(swapWww(r.keys[0]))).map((r) => r.keys[0]);
  const parts: string[] = [];
  if (http.length) parts.push(`${http.length} http:// cop${http.length === 1 ? "y" : "ies"} of https pages (${http.slice(0, 3).join(", ")}): redirect http to https so Google keeps one version`);
  if (www.length) parts.push(`${www.length} www copy${www.length === 1 ? "" : " pages"} (${www.slice(0, 3).join(", ")}): redirect www and non-www to one host`);
  if (params.length) parts.push(`${params.length} URL${params.length === 1 ? "" : "s"} with tracking or query parameters (${params.slice(0, 3).join(", ")}): add a canonical tag pointing at the clean URL`);
  return parts.length ? `_Duplicate URLs in search: ${parts.join("; ")}._` : "";
}

function withBrand(f: Filter[] | undefined, brandRegex?: string): Filter[] {
  const out = [...(f ?? [])];
  if (brandRegex) out.push({ dimension: "query", operator: "excludingRegex", expression: `(?i)${brandRegex}` });
  return out;
}

function truncNote(truncated: boolean, shown: number) {
  return truncated ? `\n_Showing the first ${int(shown)} rows; more exist. Raise maxRows or add filters for the rest._` : "";
}

const READ = { readOnlyHint: true, openWorldHint: true } as const;

export const FAMILIES: Record<string, string[]> = {
  core: ["connect_account", "list_sites", "site_overview", "search_analytics", "page_report", "query_report"],
  insights: ["all_sites_overview", "compare_periods", "diagnose_traffic_drop", "update_impact", "find_anomalies", "find_content_decay", "find_opportunities", "find_low_ctr", "find_cannibalization", "analyze_queries", "brand_split", "section_report"],
  indexing: ["inspect_url", "audit_indexing", "list_sitemaps", "page_speed"],
  write: ["submit_sitemap", "delete_sitemap", "add_site", "delete_site", "request_indexing"],
};

/** GSC_TOOLS="core,indexing" or "core,find_opportunities" trims the tool list so it costs fewer tokens in every conversation. */
export function toolFilter(spec = process.env.GSC_TOOLS): (name: string) => boolean {
  if (!spec?.trim()) return () => true;
  const allowed = new Set<string>(["connect_account"]);
  for (const part of spec.split(",").map((x) => x.trim()).filter(Boolean)) {
    for (const name of FAMILIES[part] ?? [part]) allowed.add(name);
  }
  return (name) => allowed.has(name);
}

export function registerTools(server: McpServer, gsc: GscClient, opts: { writes: boolean; auth?: LazyAuth; demo?: boolean }) {
  const allow = toolFilter();
  const reg = ((name: string, config: any, cb: any) => (allow(name) ? server.registerTool(name, config, cb) : undefined)) as McpServer["registerTool"];
  // ---------------------------------------------------------------- account

  reg(
    "connect_account",
    {
      title: "Connect Google Search Console",
      description:
        "Check whether Search Console is connected and, if not, start Google sign-in. Returns a link for the user to open. Use this whenever another tool says Search Console is not connected.",
      inputSchema: {
        profile: z.string().optional().describe("Save under this profile name, for connecting a second Google account"),
        write: z.boolean().optional().describe("Also ask permission to submit and remove sitemaps"),
      },
      annotations: { readOnlyHint: false, openWorldHint: true, idempotentHint: true },
    },
    wrap(async (a) => {
      if (opts.demo) return "Demo mode is on (GSC_DEMO=1), so no Google account is needed. Remove GSC_DEMO from the MCP config to use real data.";
      const wanted = a.profile || profileName();
      if (!a.profile && !a.write) {
        try {
          const sites = await gsc.listSites(true);
          const auth = await opts.auth?.get();
          return `Already connected${auth ? ` via ${auth.method}` : ""}. ${sites.length} properties: ${sites.map((s) => s.siteUrl).join(", ")}`;
        } catch (e) {
          if (!(e instanceof NotConfiguredError)) throw e;
        }
      }
      const client = findClient({ profile: wanted });
      if (!client) {
        return [
          "Search Console needs a one-time Google setup before signing in. Easiest path: ask the user to run this in a terminal, it walks them through everything:",
          "",
          "    npx -y @xevrion/gsc-mcp setup",
          "",
          "Or do it by hand (about 2 minutes, free), then call connect_account again:",
          ...SETUP_STEPS.map((s, i) => `${i + 1}. ${s.title}: ${s.url}`),
          "",
          "Once the JSON is in the Downloads folder it is picked up automatically.",
        ].join("\n");
      }
      const { authUrl, done } = await startLogin({ client, profile: wanted, write: a.write });
      done
        .then(() => {
          opts.auth?.reset();
          gsc.clearCache();
        })
        .catch(() => {});
      return [
        "A Google sign-in page should have opened in the browser. If not, ask the user to open this link:",
        "",
        authUrl,
        "",
        `After they approve, Search Console is connected (profile "${wanted}"). Wait for the user to confirm, then retry the original request.`,
        `If Google warns the app is unverified, click Advanced, then "Go to gsc-mcp (unsafe)". gsc-mcp only asks to read Search Console, and the data goes straight to this computer.`,
      ].join("\n");
    }),
  );

  reg(
    "list_sites",
    {
      title: "List Search Console properties",
      description: "Every Search Console property this account can access, with permission level. Use it when you do not know which site the user means.",
      inputSchema: {},
      annotations: READ,
    },
    wrap(async () => {
      const sites = await gsc.listSites(true);
      if (!sites.length) return "This Google account has no Search Console properties. Add it as a user on a property (Search Console > Settings > Users and permissions).";
      const profiles = Object.keys(readStore().profiles);
      const multi = sites.some((s) => s.account);
      return (
        table(["property", "permission", "kind", ...(multi ? ["account"] : [])], sites.map((s) => [s.siteUrl, s.permissionLevel, s.siteUrl.startsWith("sc-domain:") ? "domain" : "url-prefix", ...(multi ? [s.account] : [])])) +
        (profiles.length > 1 ? `\n\nConnected accounts: ${profiles.join(", ")}. Each property is used through the account that can see it.` : "")
      );
    }),
  );

  // ---------------------------------------------------------------- overviews

  reg(
    "site_overview",
    {
      title: "Site performance overview",
      description:
        "One-call health check: clicks, impressions, CTR and position against the previous period and last year, top queries and pages with changes, devices, countries, and how much traffic Google hides as anonymous queries. Best first tool for 'how is my site doing'.",
      inputSchema: { site, range, type },
      annotations: READ,
    },
    wrap(async (a) => {
      const siteUrl = await gsc.resolveSite(a.site);
      const cur = await gsc.range(siteUrl, a);
      const prev = previousPeriod(cur);
      const yoy = yearAgo(cur);
      const base = { type: a.type };
      const [t, tp, ty, q, qp, p, pp, d, c, fresh] = await Promise.all([
        gsc.totals(siteUrl, { ...cur, ...base }),
        gsc.totals(siteUrl, { ...prev, ...base }),
        gsc.totals(siteUrl, { ...yoy, ...base }).catch(() => null),
        gsc.queryAll(siteUrl, { ...cur, ...base, dimensions: ["query"], maxRows: 25_000 }),
        gsc.query(siteUrl, { ...prev, ...base, dimensions: ["query"], maxRows: 5_000 }),
        gsc.queryAll(siteUrl, { ...cur, ...base, dimensions: ["page"], maxRows: 5_000 }),
        gsc.query(siteUrl, { ...prev, ...base, dimensions: ["page"], maxRows: 5_000 }),
        gsc.query(siteUrl, { ...cur, ...base, dimensions: ["device"] }),
        gsc.query(siteUrl, { ...cur, ...base, dimensions: ["country"], maxRows: 5 }),
        gsc.freshness(siteUrl).catch(() => ({}) as { latest?: string; latestFinal?: string }),
      ]);
      const qpm = new Map(qp.map((r) => [r.keys[0], r]));
      const ppm = new Map(pp.map((r) => [r.keys[0], r]));
      const yo = ty && ty.impressions ? ty : null;
      const queryClicks = q.rows.reduce((s, r) => s + r.clicks, 0);
      const hidden = t.clicks ? Math.max(0, 1 - queryClicks / t.clicks) : 0;
      const top3 = q.rows.filter((r) => r.position <= 3).length;
      const top10 = q.rows.filter((r) => r.position <= 10).length;
      const posChange = tp.position - t.position;
      return [
        header(siteUrl, cur, `vs ${prev.startDate} to ${prev.endDate}`),
        "",
        table(
          ["metric", "current", "previous", "change", ...(yo ? ["year ago", "YoY"] : [])],
          [
            ["clicks", int(t.clicks), int(tp.clicks), delta(t.clicks, tp.clicks), ...(yo ? [int(yo.clicks), delta(t.clicks, yo.clicks)] : [])],
            ["impressions", int(t.impressions), int(tp.impressions), delta(t.impressions, tp.impressions), ...(yo ? [int(yo.impressions), delta(t.impressions, yo.impressions)] : [])],
            ["CTR", pct(t.ctr, 2), pct(tp.ctr, 2), delta(t.ctr, tp.ctr), ...(yo ? [pct(yo.ctr, 2), delta(t.ctr, yo.ctr)] : [])],
            ["avg position", pos(t.position), pos(tp.position), `${posChange >= 0 ? "better by" : "worse by"} ${Math.abs(posChange).toFixed(1)}`, ...(yo ? [pos(yo.position), ""] : [])],
          ],
        ),
        "",
        fresh.latest
          ? `Data is final through ${fresh.latestFinal ?? "?"}${fresh.latest !== fresh.latestFinal ? `; partial data reaches ${fresh.latest} but is left out because it still changes (ask for fresh data to include it)` : ""}.`
          : "",
        `${int(q.rows.length)}${q.truncated ? "+" : ""} queries with impressions; ${int(top3)} in the top 3, ${int(top10)} on page one. ${pct(hidden, 0)} of clicks come from anonymized queries Google does not list.`,
        "",
        "**Top queries**",
        table(["query", "clicks", "Δ clicks", "impr", "CTR", "pos"], q.rows.slice(0, 10).map((r) => [r.keys[0], int(r.clicks), delta(r.clicks, qpm.get(r.keys[0])?.clicks ?? 0), int(r.impressions), pct(r.ctr), pos(r.position)])),
        "",
        "**Top pages**",
        table(["page", "clicks", "Δ clicks", "impr", "CTR", "pos"], p.rows.slice(0, 10).map((r) => [r.keys[0], int(r.clicks), delta(r.clicks, ppm.get(r.keys[0])?.clicks ?? 0), int(r.impressions), pct(r.ctr), pos(r.position)])),
        jumpLinkNote(p.jumpLinks),
        duplicateUrlNote(p.rows),
        "",
        "**Devices**",
        table(["device", "clicks", "share", "CTR", "pos"], d.map((r) => [r.keys[0], int(r.clicks), pct(t.clicks ? r.clicks / t.clicks : 0), pct(r.ctr), pos(r.position)])),
        "",
        "**Top countries**",
        table(["country", "clicks", "impr", "CTR", "pos"], c.map((r) => [r.keys[0], int(r.clicks), int(r.impressions), pct(r.ctr), pos(r.position)])),
      ].join("\n");
    }),
  );

  reg(
    "all_sites_overview",
    {
      title: "Compare all properties",
      description: "Clicks, impressions, CTR and position for every property side by side, with change against the previous period. Use it for agencies or anyone with several sites.",
      inputSchema: { range },
      annotations: READ,
    },
    wrap(async (a) => {
      const cur = resolveRange(a);
      const prev = previousPeriod(cur);
      const sites = (await gsc.listSites(true)).filter((s) => s.permissionLevel !== "siteUnverifiedUser");
      const rows = await mapLimit(sites, 4, async (s) => {
        try {
          const [t, p] = await Promise.all([gsc.totals(s.siteUrl, cur), gsc.totals(s.siteUrl, prev)]);
          return { site: s.siteUrl, t, p };
        } catch (e) {
          return { site: s.siteUrl, error: (e as Error).message };
        }
      });
      rows.sort((x, y) => ("t" in x && x.t ? x.t.clicks : -1) < ("t" in y && y.t ? y.t.clicks : -1) ? 1 : -1);
      return [
        `${sites.length} properties · ${cur.startDate} to ${cur.endDate} vs previous period`,
        "",
        table(
          ["property", "clicks", "Δ", "impr", "Δ", "CTR", "pos"],
          rows.map((r) => ("error" in r && r.error ? [r.site, "error", r.error, "", "", "", ""] : [r.site, int(r.t!.clicks), delta(r.t!.clicks, r.p!.clicks), int(r.t!.impressions), delta(r.t!.impressions, r.p!.impressions), pct(r.t!.ctr), pos(r.t!.position)])),
        ),
      ].join("\n");
    }),
  );

  // ---------------------------------------------------------------- raw data

  reg(
    "search_analytics",
    {
      title: "Query search analytics",
      description:
        "Raw Search Console performance data grouped by any dimensions, with filters. Pages past Google's 25,000-row limit automatically and says when results were cut off. Use dimensions [\"hour\"] for hourly data from the last 10 days, or [\"date\"] for a daily trend.",
      inputSchema: {
        site,
        range,
        dimensions: list(z.enum(DIMENSIONS)).optional().describe('Group by, e.g. ["query"], ["page","query"], ["date"], ["hour"]. Empty gives totals.'),
        filter: filterSpec,
        countries: list(z.string()).optional().describe('Match any of these countries (ISO alpha-3), e.g. ["usa","gbr"]'),
        devices: list(z.enum(["DESKTOP", "MOBILE", "TABLET"])).optional().describe("Match any of these devices"),
        type,
        aggregationType: z.enum(["auto", "byPage", "byProperty"]).optional(),
        fresh: z.boolean().optional().describe("Include fresh, not yet final data from the last ~2 days"),
        orderBy: z.enum(["clicks", "impressions", "ctr", "position"]).optional().describe("Sort descending by this metric (position sorts best first). Default clicks; date and hour sort by time."),
        maxRows: z.number().int().min(1).max(100_000).optional().describe("Default 100. Keep it small unless you need everything; 1,000 rows is about 30k tokens."),
        format: z.enum(["table", "json", "csv"]).optional().describe("table (default, compact), json or csv"),
        keepJumpLinks: z.boolean().optional().describe("Keep page#section URLs as rows"),
      },
      annotations: READ,
    },
    wrap(async (a) => {
      const siteUrl = await gsc.resolveSite(a.site);
      const dims = (a.dimensions ?? []) as Dimension[];
      const r = dims.includes("hour") && !a.range ? resolveRange({ range: "last7d", fresh: true }) : await gsc.range(siteUrl, a);
      const filterLists = [
        ...(a.countries?.length ? [{ dimension: "country" as const, values: a.countries.map((c) => c.toLowerCase()) }] : []),
        ...(a.devices?.length ? [{ dimension: "device" as const, values: a.devices }] : []),
      ];
      const { rows, truncated, jumpLinks } = await gsc.queryAll(siteUrl, {
        ...r,
        keepJumpLinks: a.keepJumpLinks,
        dimensions: dims,
        filters: filtersOf(a),
        filterLists,
        type: a.type,
        aggregationType: a.aggregationType,
        dataState: dims.includes("hour") ? "hourly_all" : a.fresh ? "all" : "final",
        maxRows: a.maxRows ?? 100,
      });
      const key = a.orderBy ?? "clicks";
      if ((dims[0] === "date" || dims[0] === "hour") && !a.orderBy) rows.sort((x, y) => x.keys[0].localeCompare(y.keys[0]));
      else rows.sort((x, y) => (key === "position" ? x.position - y.position : y[key] - x[key]));
      if (a.format === "json") return JSON.stringify({ site: siteUrl, ...r, dimensions: dims, truncated, rows });
      const cols = dims.length ? dims : ["total"];
      if (a.format === "csv") {
        const q = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
        return [[...cols, "clicks", "impressions", "ctr", "position"].join(","), ...rows.map((x) => [...(dims.length ? x.keys : ["all"]).map(q), x.clicks, x.impressions, x.ctr.toFixed(4), x.position.toFixed(2)].join(","))].join("\n");
      }
      return [
        header(siteUrl, r, `${int(rows.length)} rows${dims.length ? ` by ${dims.join(", ")}` : ""}`),
        "",
        table([...cols, "clicks", "impr", "CTR", "pos"], rows.map((x) => [...(dims.length ? x.keys : ["all"]), int(x.clicks), int(x.impressions), pct(x.ctr, 2), pos(x.position)])),
        truncNote(truncated, rows.length) + (jumpLinks ? `\n${jumpLinkNote(jumpLinks)}` : ""),
      ].join("\n");
    }),
  );

  // ---------------------------------------------------------------- change

  reg(
    "compare_periods",
    {
      title: "Compare two periods",
      description: "Biggest winners and losers between this period and the previous one (or the same period last year), by query, page, country, device or search appearance.",
      inputSchema: {
        site,
        range,
        dimension: z.enum(["query", "page", "country", "device", "searchAppearance"]).default("page"),
        against: z.enum(["previous", "yearAgo"]).default("previous"),
        filter: filterSpec,
        type,
        limit: limit(15, 200),
      },
      annotations: READ,
    },
    wrap(async (a) => {
      const siteUrl = await gsc.resolveSite(a.site);
      const cur = await gsc.range(siteUrl, a);
      const prev = a.against === "yearAgo" ? yearAgo(cur) : previousPeriod(cur);
      const q = (r: DateRange) => gsc.query(siteUrl, { ...r, dimensions: [a.dimension], filters: filtersOf(a), type: a.type, maxRows: 25_000 });
      const [c, p] = await Promise.all([q(cur), q(prev)]);
      const changes = compareRows(c, p);
      const totalNow = c.reduce((s, r) => s + r.clicks, 0);
      const totalPrev = p.reduce((s, r) => s + r.clicks, 0);
      const fmtRows = (rows: typeof changes) =>
        table([a.dimension, "clicks", "before", "Δ", "Δ%", "pos", "pos before"], rows.map((x) => [x.key, int(x.clicks), int(x.prevClicks), signed(x.clicksDelta), signedPct(x.clicksPct), pos(x.position), pos(x.prevPosition)]));
      const winners = changes.filter((x) => x.clicksDelta > 0).sort((x, y) => y.clicksDelta - x.clicksDelta).slice(0, a.limit);
      const losers = changes.filter((x) => x.clicksDelta < 0).sort((x, y) => x.clicksDelta - y.clicksDelta).slice(0, a.limit);
      const gone = changes.filter((x) => x.clicks === 0 && x.prevClicks > 0).length;
      return [
        header(siteUrl, cur, `vs ${prev.startDate} to ${prev.endDate}`),
        `Clicks ${int(totalNow)} vs ${int(totalPrev)} (${delta(totalNow, totalPrev)}). ${gone} ${a.dimension} rows that had clicks before have none now.`,
        "",
        "**Losers**",
        fmtRows(losers),
        "",
        "**Winners**",
        fmtRows(winners),
      ].join("\n");
    }),
  );

  reg(
    "diagnose_traffic_drop",
    {
      title: "Diagnose a traffic drop",
      description:
        "Explains why clicks changed: finds the day the trend broke, checks it against Google's confirmed algorithm updates, and splits the change into lost pages, ranking drops, CTR drops (same rank, fewer clicks) and lower search demand. Use for 'why did my traffic drop?'.",
      inputSchema: {
        site,
        range: range.describe('The period after the drop, compared with the one before it. last28d (default), last3m, ... or "2026-01-01..2026-01-31"'),
        dimension: z.enum(["page", "query"]).default("page"),
        limit: limit(10, 100),
      },
      annotations: READ,
    },
    wrap(async (a) => {
      const siteUrl = await gsc.resolveSite(a.site);
      const cur = await gsc.range(siteUrl, a);
      const prev = previousPeriod(cur);
      const daily = { startDate: prev.startDate, endDate: cur.endDate };
      const [c, p, days, updates] = await Promise.all([
        gsc.query(siteUrl, { ...cur, dimensions: [a.dimension], maxRows: 25_000 }),
        gsc.query(siteUrl, { ...prev, dimensions: [a.dimension], maxRows: 25_000 }),
        gsc.query(siteUrl, { ...daily, dimensions: ["date"], maxRows: 1000 }),
        googleUpdates(gsc.fetchImpl).catch(() => []),
      ]);
      days.sort((x, y) => x.keys[0].localeCompare(y.keys[0]));
      const cp = changePoint(days.map((d) => ({ date: d.keys[0], value: d.clicks })));
      const parts = attributeChanges(c, p);
      const totals = { lost: 0, ranking: 0, ctr: 0, demand: 0, new: 0 } as Record<string, number>;
      for (const x of parts) totals[x.reason] += x.clicksDelta;
      const now = c.reduce((s, r) => s + r.clicks, 0);
      const before = p.reduce((s, r) => s + r.clicks, 0);
      const windowStart = parse(daily.startDate).getTime();
      const overlapping = updates.filter((u) => parse(u.end ?? fmt(new Date())).getTime() >= windowStart);
      const near = cp ? overlapping.filter((u) => Math.abs(parse(u.begin).getTime() - parse(cp.date).getTime()) <= 14 * 86_400_000 || (parse(cp.date) >= parse(u.begin) && parse(cp.date) <= parse(u.end ?? fmt(new Date())))) : [];
      if (before < 10 && now > before) {
        return [
          header(siteUrl, cur, `vs ${prev.startDate} to ${prev.endDate}`),
          `Clicks ${int(now)} vs ${int(before)}: there is no drop to diagnose. The site had almost no search traffic in the previous period, so it is new or just started ranking.`,
          cp ? `Traffic took off around **${cp.date}** (~${int(cp.before)} → ~${int(cp.after)} clicks a day).` : "",
          "Use find_anomalies to see launch-day spikes, or site_overview for where the traffic comes from.",
        ].filter(Boolean).join("\n");
      }
      const losers = parts.filter((x) => x.clicksDelta < 0).sort((x, y) => x.clicksDelta - y.clicksDelta).slice(0, a.limit);
      const labels: Record<string, string> = { lost: "Pages/queries that vanished", ranking: "Ranking drops", ctr: "CTR drops at similar rank", demand: "Lower search demand", new: "New pages/queries" };
      return [
        header(siteUrl, cur, `vs ${prev.startDate} to ${prev.endDate}`),
        `Clicks ${int(now)} vs ${int(before)} (${delta(now, before)}, ${signed(now - before)}).`,
        "",
        cp
          ? `**Trend break:** around **${cp.date}**, daily clicks went from ~${int(cp.before)} to ~${int(cp.after)}.`
          : "**Trend break:** no single day where the trend clearly changed; the change is gradual.",
        near.length
          ? `**Matches a Google update:** ${near.map((u) => `${u.name} (${u.begin}${u.end ? ` to ${u.end}` : ", ongoing"})`).join("; ")}.`
          : overlapping.length
            ? `Google updates in this window, not lined up with the break: ${overlapping.map((u) => `${u.name} (${u.begin})`).join("; ")}.`
            : "No confirmed Google ranking updates in this window.",
        "",
        "**Where the change came from**",
        table(["cause", "clicks Δ"], Object.entries(totals).filter(([, v]) => v !== 0).sort((x, y) => x[1] - y[1]).map(([k, v]) => [labels[k], signed(v)])),
        "",
        `**Biggest ${a.dimension} losses**`,
        table([a.dimension, "clicks Δ", "cause", "detail"], losers.map((x) => [x.key, signed(x.clicksDelta), x.reason, x.detail])),
        "",
        "Reading it: ranking drops point at content quality or competition (and core updates); CTR drops at a similar rank usually mean a new SERP feature or AI Overview, or a weaker title; demand drops are seasonal or market-wide and not a site problem.",
      ].join("\n");
    }),
  );

  reg(
    "find_content_decay",
    {
      title: "Find decaying content",
      description:
        "Pages losing clicks steadily over several months, fitted with a trend line so one bad month is not flagged. Each page gets a likely cause (ranking, CTR, or demand). These are the best candidates for a content refresh.",
      inputSchema: {
        site,
        periods: z.number().int().min(3).max(12).default(6).describe("Number of consecutive 28-day periods to analyse"),
        minClicks: z.number().default(20).describe("Minimum average clicks per period in the early half"),
        minDecline: z.number().min(0).max(1).default(0.25).describe("Minimum drop from the early to the late average, as a fraction"),
        filter: filterSpec,
        limit: limit(20, 200),
      },
      annotations: READ,
    },
    wrap(async (a) => {
      const siteUrl = await gsc.resolveSite(a.site);
      const last = (await gsc.range(siteUrl, { range: "last28d" }));
      const ranges: DateRange[] = [last];
      while (ranges.length < a.periods) ranges.unshift(previousPeriod(ranges[0]));
      const periods = await Promise.all(ranges.map((r) => gsc.query(siteUrl, { ...r, dimensions: ["page"], filters: filtersOf(a), maxRows: 25_000 })));
      const decays = contentDecay(periods, { minClicks: a.minClicks, minDecline: a.minDecline, minR2: 0.5 }).slice(0, a.limit);
      if (!decays.length) return `${header(siteUrl, { startDate: ranges[0].startDate, endDate: last.endDate })}\n\nNo pages are in steady decline at these thresholds.`;
      return [
        header(siteUrl, { startDate: ranges[0].startDate, endDate: last.endDate }, `${a.periods} × 28-day periods`),
        "",
        table(
          ["page", "clicks per period (oldest → newest)", "change", "trend fit", "pos Δ", "likely cause"],
          decays.map((d) => [d.key, d.series.map((n) => int(n)).join(" → "), signedPct(d.change), d.r2.toFixed(2), (d.positionChange >= 0 ? "+" : "") + d.positionChange.toFixed(1), d.cause]),
        ),
        "",
        "pos Δ above zero means the page ranks worse now. ranking: refresh and expand the content; ctr: rewrite the title and description; demand: interest is falling, refresh only if the topic matters.",
      ].join("\n");
    }),
  );

  // ---------------------------------------------------------------- opportunities

  reg(
    "find_opportunities",
    {
      title: "Find striking-distance keywords",
      description:
        "Quick wins: queries (or pages) ranking just off the top spots with real impressions, ranked by extra clicks if they reached the target position. The estimate uses this site's own CTR curve, not an industry average.",
      inputSchema: {
        site,
        range,
        dimension: z.enum(["query", "page"]).default("query"),
        minPosition: z.number().default(4),
        maxPosition: z.number().default(20),
        minImpressions: z.number().default(50),
        targetPosition: z.number().default(3),
        brand,
        filter: filterSpec,
        limit: limit(25),
      },
      annotations: READ,
    },
    wrap(async (a) => {
      const siteUrl = await gsc.resolveSite(a.site);
      const r = await gsc.range(siteUrl, a);
      const f = withBrand(filtersOf(a), a.brand);
      const [rows, curve, fit] = await rowsAndCurve(gsc, siteUrl, r, a.dimension, f);
      const all = strikingDistance(rows, curve, a);
      const shown = all.slice(0, a.limit);
      const total = all.reduce((s, x) => s + x.potentialClicks, 0);
      return [
        header(siteUrl, r, `positions ${a.minPosition}-${a.maxPosition}, ≥${a.minImpressions} impressions`),
        `${all.length} opportunities worth up to ~${int(total)} extra clicks in this period. Expected CTR at position ${a.targetPosition}: ${pct(curve(a.targetPosition))} (${fit.personalized.includes(Math.round(a.targetPosition)) ? "measured on this site" : `industry curve scaled to this site's ${fit.siteFactor.toFixed(2)}× CTR`}).`,
        "",
        table([a.dimension, "pos", "impr", "clicks", "CTR", "+clicks at target"], shown.map((x) => [x.key, pos(x.position), int(x.impressions), int(x.clicks), pct(x.ctr), int(x.potentialClicks)])),
      ].join("\n");
    }),
  );

  reg(
    "find_low_ctr",
    {
      title: "Find weak titles (low CTR)",
      description: "Pages or queries that rank well but get clicked much less than this site normally does at that position. Usually fixed by a better title and meta description.",
      inputSchema: {
        site,
        range,
        dimension: z.enum(["query", "page"]).default("page"),
        maxPosition: z.number().default(10),
        minImpressions: z.number().default(200),
        threshold: z.number().min(0).max(1).default(0.6).describe("Flag rows whose CTR is below this fraction of expected"),
        brand,
        filter: filterSpec,
        limit: limit(25),
      },
      annotations: READ,
    },
    wrap(async (a) => {
      const siteUrl = await gsc.resolveSite(a.site);
      const r = await gsc.range(siteUrl, a);
      const f = withBrand(filtersOf(a), a.brand);
      const [rows, curve, fit] = await rowsAndCurve(gsc, siteUrl, r, a.dimension, f);
      const found = lowCtr(rows, curve, a).slice(0, a.limit);
      return [
        header(siteUrl, r, `CTR below ${pct(a.threshold, 0)} of what this site usually gets at that position`),
        `This site's CTR runs at ${fit.siteFactor.toFixed(2)}× a typical search result, and expectations are scaled to match.`,
        "",
        table([a.dimension, "pos", "impr", "CTR", "expected", "clicks missed"], found.map((x) => [x.key, pos(x.position), int(x.impressions), pct(x.ctr), pct(x.expectedCtr), int(x.potentialClicks)])),
      ].join("\n");
    }),
  );

  reg(
    "find_cannibalization",
    {
      title: "Find keyword cannibalization",
      description:
        "Queries where two or more of your pages split the impressions, so they compete and usually both rank worse. Scored with a concentration index (0 means one page owns the query) and ranked by impressions at stake.",
      inputSchema: {
        site,
        range,
        minImpressions: z.number().default(100).describe("Minimum total impressions for a query"),
        minShare: z.number().min(0).max(1).default(0.1).describe("A page needs at least this share of the query's impressions to count"),
        brand,
        filter: filterSpec,
        limit: limit(20, 200),
      },
      annotations: READ,
    },
    wrap(async (a) => {
      const siteUrl = await gsc.resolveSite(a.site);
      const r = await gsc.range(siteUrl, a);
      // Brand searches show the homepage plus sitelinks, which is not competition, so leave them out by default.
      const brandRegex = a.brand === "" ? undefined : (a.brand ?? defaultBrand(siteUrl));
      const { rows, truncated } = await gsc.queryAll(siteUrl, { ...r, dimensions: ["query", "page"], filters: withBrand(filtersOf(a), brandRegex), maxRows: 50_000 });
      const groups = cannibalization(rows, a).slice(0, a.limit);
      const brandLabel = a.brand ? `/${a.brand}/i` : `"${brandRegex?.replace(/\[ -\]\?/g, "")}" (any spacing)`;
      const brandNote = brandRegex ? `Branded queries matching ${brandLabel} are left out; pass brand: "" to include them.` : "";
      if (!groups.length) return `${header(siteUrl, r)}\n\nNo cannibalization at these thresholds. ${brandNote}`;
      // Daily evidence for the worst few: if Google keeps swapping which page it
      // shows, the pages really are competing rather than serving two intents.
      const flips = new Map<string, number>();
      await mapLimit(groups.slice(0, 5), 5, async (g) => {
        const daily = await gsc.query(siteUrl, { ...r, dimensions: ["date", "page"], filters: [{ dimension: "query", operator: "equals", expression: g.query }], maxRows: 5_000 });
        const leader = new Map<string, Row>();
        for (const d of daily) if (!leader.has(d.keys[0]) || d.impressions > leader.get(d.keys[0])!.impressions) leader.set(d.keys[0], d);
        const seq = [...leader.entries()].sort((x, y) => x[0].localeCompare(y[0])).map(([, d]) => d.keys[1]);
        flips.set(g.query, seq.filter((p, i) => i > 0 && p !== seq[i - 1]).length);
      });
      return [
        header(siteUrl, r, `${groups.length} queries split across pages`) + (brandNote ? `\n${brandNote}` : ""),
        ...groups.map(
          (g) =>
            `**${g.query}** · ${int(g.impressions)} impr, ${int(g.clicks)} clicks, split ${g.conflict.toFixed(2)}${flips.has(g.query) ? `, Google switched the top page ${flips.get(g.query)} times` : ""}\n` +
            table(["page", "share", "impr", "clicks", "pos"], g.pages.map((p) => [p.page, pct(p.share, 0), int(p.impressions), int(p.clicks), pos(p.position)])),
        ),
        "Fix by merging the weaker page into the stronger one with a 301, or by making each page clearly target a different intent and linking between them." + truncNote(truncated, rows.length),
      ].join("\n\n");
    }),
  );

  // ---------------------------------------------------------------- segments

  reg(
    "brand_split",
    {
      title: "Branded vs non-branded traffic",
      description:
        "Splits clicks into branded searches (people looking for you) and non-branded (SEO-earned), with change against the previous period. Uses Google's own brand classification when available, otherwise a brand regex.",
      inputSchema: { site, range, brand: brand.describe('Regex for branded queries, e.g. "acme|acme ?corp". Defaults to the domain name.') },
      annotations: READ,
    },
    wrap(async (a) => {
      const siteUrl = await gsc.resolveSite(a.site);
      const cur = await gsc.range(siteUrl, a);
      const prev = previousPeriod(cur);
      const viaGoogle = async (r: DateRange) => gsc.query(siteUrl, { ...r, dimensions: ["brandedClassification"], maxRows: 5 }).catch(() => [] as Row[]);
      let source = "Google's branded query classification";
      let [c, p] = await Promise.all([viaGoogle(cur), viaGoogle(prev)]);
      let regex = a.brand ?? defaultBrand(siteUrl);
      let typos: string[] = [];
      if (a.brand || !c.length) {
        if (!a.brand) {
          // Count real misspellings of the brand as branded too ("hachzip", "hashzip").
          const queries = await gsc.query(siteUrl, { ...cur, dimensions: ["query"], maxRows: 5_000 });
          typos = brandTypos(queries.map((r) => r.keys[0]), defaultBrand(siteUrl).replace(/\[ -\]\?/g, ""));
          if (typos.length) regex = `${regex}|${typos.join("|")}`;
        }
        source = a.brand ? `queries matching /${regex}/i` : `the domain name in any spacing${typos.length ? ` plus ${typos.length} misspelling${typos.length === 1 ? "" : "s"} found in your queries` : ""}`;
        const split = async (r: DateRange) => {
          const [b, n] = await Promise.all([
            gsc.totals(siteUrl, { ...r, filters: [{ dimension: "query", operator: "includingRegex", expression: `(?i)${regex}` }] }),
            gsc.totals(siteUrl, { ...r, filters: [{ dimension: "query", operator: "excludingRegex", expression: `(?i)${regex}` }] }),
          ]);
          return [{ ...b, keys: ["BRANDED"] }, { ...n, keys: ["NON_BRANDED"] }];
        };
        [c, p] = await Promise.all([split(cur), split(prev)]);
      }
      const pm = new Map(p.map((r) => [r.keys[0], r]));
      const total = c.reduce((s, r) => s + r.clicks, 0);
      return [
        header(siteUrl, cur, `source: ${source}`),
        "",
        table(["segment", "clicks", "share", "Δ clicks", "impr", "CTR", "pos"], c.map((r) => [r.keys[0] === "BRANDED" ? "branded" : "non-branded", int(r.clicks), pct(total ? r.clicks / total : 0), delta(r.clicks, pm.get(r.keys[0])?.clicks ?? 0), int(r.impressions), pct(r.ctr), pos(r.position)])),
        "",
        typos.length ? `Counted as branded: ${typos.join(", ")}. Pass brand to set your own pattern.` : "",
        "Anonymized queries are only counted when Google's classification is used, so regex totals can be lower than site totals.",
      ].join("\n");
    }),
  );

  reg(
    "section_report",
    {
      title: "Performance by site section",
      description: "Rolls pages up into folders (/blog/, /products/, ...) with clicks, impressions and change, so you can see which part of the site is growing or shrinking.",
      inputSchema: { site, range, depth: z.number().int().min(1).max(4).default(1).describe("Folder depth: 1 groups by /blog/, 2 by /blog/guides/"), limit: limit(30, 200) },
      annotations: READ,
    },
    wrap(async (a) => {
      const siteUrl = await gsc.resolveSite(a.site);
      const cur = await gsc.range(siteUrl, a);
      const prev = previousPeriod(cur);
      const [c, p] = await Promise.all([cur, prev].map((r) => gsc.query(siteUrl, { ...r, dimensions: ["page"], maxRows: 50_000 })));
      const hosts = new Set(c.map((r) => hostOf(r.keys[0])));
      const key = (r: Row) => sectionOf(r.keys[0], a.depth, hosts.size > 1);
      const rc = rollup(c, key);
      const rp = new Map(rollup(p, key).map((r) => [r.keys[0], r]));
      const total = rc.reduce((s, r) => s + r.clicks, 0);
      return [
        header(siteUrl, cur, `vs previous period, ${rc.length} sections`),
        "",
        table(["section", "pages", "clicks", "share", "Δ clicks", "impr", "CTR", "pos"], rc.slice(0, a.limit).map((r) => [r.keys[0], r.keys[1], int(r.clicks), pct(total ? r.clicks / total : 0), delta(r.clicks, rp.get(r.keys[0])?.clicks ?? 0), int(r.impressions), pct(r.ctr), pos(r.position)])),
      ].join("\n");
    }),
  );


  reg(
    "page_report",
    {
      title: "Deep dive on one page",
      description: "Everything about a single URL: clicks and position against the previous period, the queries it ranks for (with changes), devices, countries, and its index status. Pass since to see what changed after a date.",
      inputSchema: {
        url: z.string().url().describe("The page URL"),
        site,
        range,
        since: z.string().optional().describe("YYYY-MM-DD: compare from this date on with the same number of days before"),
        inspect: z.boolean().default(true).describe("Also run a URL inspection"),
      },
      annotations: READ,
    },
    wrap(async (a) => {
      const siteUrl = await gsc.resolveSite(a.site ?? a.url);
      const cur = a.since ? await sinceRange(gsc, siteUrl, a.since) : await gsc.range(siteUrl, a);
      const prev = previousPeriod(cur);
      const f: Filter[] = [{ dimension: "page", operator: "equals", expression: a.url }];
      const [t, tp, q, qp, d, c, insp] = await Promise.all([
        gsc.totals(siteUrl, { ...cur, filters: f }),
        gsc.totals(siteUrl, { ...prev, filters: f }),
        gsc.query(siteUrl, { ...cur, dimensions: ["query"], filters: f, maxRows: 5_000 }),
        gsc.query(siteUrl, { ...prev, dimensions: ["query"], filters: f, maxRows: 5_000 }),
        gsc.query(siteUrl, { ...cur, dimensions: ["device"], filters: f }),
        gsc.query(siteUrl, { ...cur, dimensions: ["country"], filters: f, maxRows: 5 }),
        a.inspect ? gsc.inspect(siteUrl, a.url).catch((e) => ({ error: (e as Error).message })) : Promise.resolve(null),
      ]);
      const qpm = new Map(qp.map((r) => [r.keys[0], r]));
      const i = insp && "inspectionResult" in insp ? describeInspection(a.url, insp.inspectionResult) : null;
      return [
        `**${a.url}** · ${cur.startDate} to ${cur.endDate} vs ${prev.startDate} to ${prev.endDate}${a.since ? ` (since ${a.since})` : ""}`,
        "",
        table(
          ["metric", "current", "previous", "change"],
          [
            ["clicks", int(t.clicks), int(tp.clicks), delta(t.clicks, tp.clicks)],
            ["impressions", int(t.impressions), int(tp.impressions), delta(t.impressions, tp.impressions)],
            ["CTR", pct(t.ctr, 2), pct(tp.ctr, 2), delta(t.ctr, tp.ctr)],
            ["avg position", pos(t.position), pos(tp.position), tp.position && t.position ? (tp.position - t.position >= 0 ? "better by " : "worse by ") + Math.abs(tp.position - t.position).toFixed(1) : "-"],
          ],
        ),
        i
          ? `\nIndex: **${i.status}**${i.reason ? `, ${i.reason}` : ""}; last crawl ${i.crawled}${i.problems !== "none" ? `; problems: ${i.problems}` : ""}${!i.indexed && i.link ? `\nRequest indexing in Search Console (not possible through the API): ${i.link}` : ""}`
          : insp && "error" in insp
            ? `\nIndex check failed: ${insp.error}`
            : "",
        "",
        `**Queries (${q.length})**`,
        table(["query", "clicks", "Δ clicks", "impr", "CTR", "pos", "pos before"], q.slice(0, 25).map((r) => [r.keys[0], int(r.clicks), delta(r.clicks, qpm.get(r.keys[0])?.clicks ?? 0), int(r.impressions), pct(r.ctr), pos(r.position), pos(qpm.get(r.keys[0])?.position ?? 0)])),
        "",
        "**Devices**",
        table(["device", "clicks", "impr", "CTR", "pos"], d.map((r) => [r.keys[0], int(r.clicks), int(r.impressions), pct(r.ctr), pos(r.position)])),
        "",
        "**Top countries**",
        table(["country", "clicks", "impr", "CTR", "pos"], c.map((r) => [r.keys[0], int(r.clicks), int(r.impressions), pct(r.ctr), pos(r.position)])),
      ].join("\n");
    }),
  );

  reg(
    "query_report",
    {
      title: "Deep dive on one search query",
      description: "One search query over time: position and clicks by week or day, which of your pages rank for it, devices and countries. Use it to track a keyword.",
      inputSchema: {
        query: z.string().describe("The search query, e.g. best coffee grinder"),
        site,
        range: z.string().optional().describe("Default last3m; same values as other tools"),
        match: z.enum(["exact", "contains"]).default("exact"),
      },
      annotations: READ,
    },
    wrap(async (a) => {
      const siteUrl = await gsc.resolveSite(a.site);
      const cur = await gsc.range(siteUrl, { range: a.range ?? "last3m" });
      const prev = previousPeriod(cur);
      const f: Filter[] = [{ dimension: "query", operator: a.match === "contains" ? "contains" : "equals", expression: a.query }];
      const [t, tp, days, pages, devices, countries] = await Promise.all([
        gsc.totals(siteUrl, { ...cur, filters: f }),
        gsc.totals(siteUrl, { ...prev, filters: f }),
        gsc.query(siteUrl, { ...cur, dimensions: ["date"], filters: f, maxRows: 1000 }),
        gsc.query(siteUrl, { ...cur, dimensions: ["page"], filters: f, maxRows: 20 }),
        gsc.query(siteUrl, { ...cur, dimensions: ["device"], filters: f }),
        gsc.query(siteUrl, { ...cur, dimensions: ["country"], filters: f, maxRows: 5 }),
      ]);
      if (!t.impressions) return `**"${a.query}"** · ${cur.startDate} to ${cur.endDate}\n\nNo impressions for this query on ${siteUrl}. Try match: "contains", or check the spelling with search_analytics.`;
      days.sort((x, y) => x.keys[0].localeCompare(y.keys[0]));
      const weekly = daysBetween(cur) > 35;
      const buckets = weekly ? rollup(days, (r) => weekStart(r.keys[0])).sort((x, y) => x.keys[0].localeCompare(y.keys[0])) : days;
      const impr = pages.reduce((x, r) => x + r.impressions, 0);
      return [
        `**"${a.query}"**${a.match === "contains" ? " (and queries containing it)" : ""} · ${siteUrl} · ${cur.startDate} to ${cur.endDate} vs ${prev.startDate} to ${prev.endDate}`,
        "",
        table(
          ["metric", "current", "previous", "change"],
          [
            ["clicks", int(t.clicks), int(tp.clicks), delta(t.clicks, tp.clicks)],
            ["impressions", int(t.impressions), int(tp.impressions), delta(t.impressions, tp.impressions)],
            ["CTR", pct(t.ctr, 2), pct(tp.ctr, 2), delta(t.ctr, tp.ctr)],
            ["avg position", pos(t.position), pos(tp.position), tp.position && t.position ? (tp.position - t.position >= 0 ? "better by " : "worse by ") + Math.abs(tp.position - t.position).toFixed(1) : "-"],
          ],
        ),
        "",
        `**Position over time (${weekly ? "weekly, weeks start Monday" : "daily"})**`,
        table(
          [weekly ? "week of" : "date", "pos", "clicks", "impr", "CTR"],
          buckets.map((r) => [weekly && Number(r.keys[1]) < 7 ? `${r.keys[0]} (${r.keys[1]} days)` : r.keys[0], pos(r.position), int(r.clicks), int(r.impressions), pct(r.ctr)]),
        ),
        "",
        "**Your pages for it**",
        table(["page", "share of impr", "clicks", "impr", "pos"], pages.map((r) => [r.keys[0], pct(impr ? r.impressions / impr : 0, 0), int(r.clicks), int(r.impressions), pos(r.position)])),
        pages.length > 1 ? "More than one page ranks for this; find_cannibalization checks whether they compete." : "",
        "",
        "**Devices**",
        table(["device", "clicks", "impr", "CTR", "pos"], devices.map((r) => [r.keys[0], int(r.clicks), int(r.impressions), pct(r.ctr), pos(r.position)])),
        "",
        "**Top countries**",
        table(["country", "clicks", "impr", "CTR", "pos"], countries.map((r) => [r.keys[0], int(r.clicks), int(r.impressions), pct(r.ctr), pos(r.position)])),
      ].join("\n");
    }),
  );

  reg(
    "analyze_queries",
    {
      title: "Analyze search intent and topics",
      description:
        "Breaks the site's queries into intents (question, comparison, commercial, transactional, local, branded, informational), shows long conversational AI-style searches, and clusters queries into topics. Use it to plan content or to see what people really ask.",
      inputSchema: { site, range, brand: brand.describe("Regex for branded queries. Defaults to the domain name."), filter: filterSpec, examples: z.number().int().min(0).max(20).default(5) },
      annotations: READ,
    },
    wrap(async (a) => {
      const siteUrl = await gsc.resolveSite(a.site);
      const r = await gsc.range(siteUrl, a);
      const { rows, truncated } = await gsc.queryAll(siteUrl, { ...r, dimensions: ["query"], filters: filtersOf(a), maxRows: 25_000 });
      const brandRe = new RegExp(a.brand ?? defaultBrand(siteUrl), "i");
      const byIntent = new Map<string, Row[]>();
      for (const row of rows) {
        const k = classifyQuery(row.keys[0], brandRe);
        byIntent.set(k, [...(byIntent.get(k) ?? []), row]);
      }
      const agg = (rs: Row[]) => {
        const clicks = rs.reduce((x, y) => x + y.clicks, 0);
        const impressions = rs.reduce((x, y) => x + y.impressions, 0);
        return { clicks, impressions, ctr: impressions ? clicks / impressions : 0, position: impressions ? rs.reduce((x, y) => x + y.position * y.impressions, 0) / impressions : 0 };
      };
      const conv = rows.filter((x) => isConversational(x.keys[0])).sort((x, y) => y.impressions - x.impressions);
      const convAgg = agg(conv);
      return [
        header(siteUrl, r, `${int(rows.length)}${truncated ? "+" : ""} queries`),
        "",
        "**By intent**",
        table(
          ["intent", "queries", "clicks", "impr", "CTR", "pos", "examples"],
          [...byIntent.entries()].sort((x, y) => agg(y[1]).impressions - agg(x[1]).impressions).map(([k, rs]) => {
            const g = agg(rs);
            return [k, int(rs.length), int(g.clicks), int(g.impressions), pct(g.ctr), pos(g.position), [...rs].sort((x, y) => y.impressions - x.impressions).slice(0, Math.min(a.examples, 3)).map((x) => x.keys[0]).join("; ")];
          }),
        ),
        "",
        `**Conversational / AI-style searches**: ${int(conv.length)} queries, ${int(convAgg.impressions)} impressions, ${pct(convAgg.ctr)} CTR. These long questions are what AI Overviews answer, so pages that answer them directly and early tend to keep the click.`,
        conv.length ? table(["query", "impr", "clicks", "pos"], conv.slice(0, a.examples * 2).map((x) => [x.keys[0], int(x.impressions), int(x.clicks), pos(x.position)])) : "",
        "",
        "**Topics**",
        table(["topic", "queries", "clicks", "impr", "pos", "top queries"], clusterQueries(rows).map((c) => [c.topic, c.queries, int(c.clicks), int(c.impressions), pos(c.position), c.examples.join("; ")])),
      ].join("\n");
    }),
  );

  reg(
    "find_anomalies",
    {
      title: "Find unusual days",
      description: "Days where clicks or impressions broke sharply from the same weekday in the previous four weeks: sudden drops, spikes, or tracking gaps. Good for monitoring and 'did anything weird happen?'.",
      inputSchema: { site, days: z.number().int().min(35).max(480).default(90).describe("How many days back to scan"), metric: z.enum(["clicks", "impressions"]).default("clicks"), threshold: z.number().min(1).max(10).default(2.5).describe("How unusual a day must be (z-score)"), filter: filterSpec },
      annotations: READ,
    },
    wrap(async (a) => {
      const siteUrl = await gsc.resolveSite(a.site);
      const end = (await gsc.range(siteUrl, { range: "last7d" })).endDate;
      const start = fmt(new Date(parse(end).getTime() - (a.days + 27) * 86_400_000));
      const days = await gsc.query(siteUrl, { startDate: start, endDate: end, dimensions: ["date"], filters: filtersOf(a), maxRows: 1000 });
      days.sort((x, y) => x.keys[0].localeCompare(y.keys[0]));
      const found = anomalies(days.map((d) => ({ date: d.keys[0], value: d[a.metric] })), a.threshold);
      const updates = await googleUpdates(gsc.fetchImpl).catch(() => []);
      const during = (date: string) => updates.find((u) => date >= u.begin && date <= (u.end ?? "9999"))?.name ?? "";
      if (!found.length) return `**${siteUrl}** · last ${a.days} days to ${end}\n\nNo unusual days in ${a.metric}. Traffic moved within its normal weekly range.`;
      return [
        `**${siteUrl}** · last ${a.days} days to ${end} · ${found.length} unusual days in ${a.metric}`,
        "",
        table(["date", "weekday", a.metric, "expected", "Δ", "z", "Google update running"], found.map((x) => [x.date, new Date(x.date + "T00:00:00Z").toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" }), int(x.value), int(x.expected), delta(x.value, x.expected), x.z.toFixed(1), during(x.date)])),
      ].join("\n");
    }),
  );

  reg(
    "update_impact",
    {
      title: "Google update impact",
      description: "How each confirmed Google core, spam and other ranking update over the last 16 months affected this site: average daily clicks and position in the two weeks before it started against the two weeks after it finished.",
      inputSchema: { site, filter: filterSpec },
      annotations: READ,
    },
    wrap(async (a) => {
      const siteUrl = await gsc.resolveSite(a.site);
      const r = (await gsc.range(siteUrl, { range: "last16m" }));
      const [days, updates] = await Promise.all([gsc.query(siteUrl, { ...r, dimensions: ["date"], filters: filtersOf(a), maxRows: 1000 }), googleUpdates(gsc.fetchImpl)]);
      const impact = updateImpact(days, updates);
      if (!impact.length) return `**${siteUrl}**\n\nNot enough data around any confirmed update to measure impact.`;
      return [
        `**${siteUrl}** · ${impact.length} confirmed Google updates · avg daily clicks 14 days before vs 14 days after`,
        "",
        table(["update", "dates", "clicks/day before", "after", "change", "pos before", "pos after"], impact.map((u) => [u.name, `${u.begin} to ${u.end ?? "ongoing"}`, int(u.before), int(u.after), signedPct(u.change), pos(u.posBefore), pos(u.posAfter)])),
        "",
        "Seasonality, launches and promotions also move these numbers. Treat a change under about 10% as noise unless position moved too, and ignore updates from before the site had steady traffic.",
      ].join("\n");
    }),
  );

  reg(
    "page_speed",
    {
      title: "Page speed and Core Web Vitals",
      description:
        "Core Web Vitals from real Chrome users (LCP, INP, CLS at the 75th percentile, pass or fail) plus a Lighthouse lab score and the biggest fixes, for one or more URLs. Takes 10 to 30 seconds per URL.",
      inputSchema: { urls: list(z.string().url()).describe("Up to 5 URLs"), strategy: z.enum(["mobile", "desktop"]).default("mobile") },
      annotations: READ,
    },
    wrap(async (a, extra) => {
      if (!a.urls.length || a.urls.length > 5) throw new Error("Pass between 1 and 5 URLs");
      let n = 0;
      const results = await mapLimit(a.urls, 3, async (u) => {
        const r = await gsc.pageSpeed(u, a.strategy).catch((e: Error) => e);
        n++;
        const token = extra._meta?.progressToken;
        if (token !== undefined) await extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: n, total: a.urls.length } }).catch(() => {});
        return r;
      });
      const cat = (m?: { p75: number; category: string }, unit = "ms") => (m ? `${unit === "cls" ? (m.p75 / 100).toFixed(2) : unit === "s" ? (m.p75 / 1000).toFixed(1) + " s" : m.p75 + " ms"} ${m.category === "FAST" ? "good" : m.category === "AVERAGE" ? "needs work" : "poor"}` : "no data");
      return results
        .map((r, i) => {
          if (r instanceof Error) return `**${a.urls[i]}**\n${r.message}`;
          const f = r.field ?? r.origin;
          const passes = f?.lcp && f?.cls && f.lcp.category === "FAST" && f.cls.category === "FAST" && (!f.inp || f.inp.category === "FAST");
          return [
            `**${r.url}** · ${r.strategy} · Lighthouse ${r.score !== undefined ? Math.round(r.score * 100) : "?"}/100`,
            f
              ? `Real users${r.field?.originFallback || !r.field ? " (whole-site data, not enough for this page)" : ""}: Core Web Vitals **${passes ? "PASS" : "FAIL"}**`
              : "Not enough real-user traffic for Core Web Vitals; lab numbers only.",
            f ? table(["metric", "75th percentile"], [["LCP (loading)", cat(f.lcp, "s")], ["INP (responsiveness)", cat(f.inp)], ["CLS (layout shift)", cat(f.cls, "cls")], ["TTFB (server)", cat(f.ttfb)]]) : "",
            `Lab: LCP ${r.lab.lcp ?? "-"}, CLS ${r.lab.cls ?? "-"}, TBT ${r.lab.tbt ?? "-"}, Speed Index ${r.lab.si ?? "-"}`,
            r.opportunities.length ? `Biggest fixes: ${r.opportunities.map((o) => `${o.title} (~${(o.savingsMs / 1000).toFixed(1)} s)`).join("; ")}` : "",
          ]
            .filter(Boolean)
            .join("\n");
        })
        .join("\n\n");
    }),
  );

  // ---------------------------------------------------------------- indexing

  reg(
    "inspect_url",
    {
      title: "Check if URLs are indexed",
      description:
        "Index status for up to 100 URLs: indexed or not and why, last crawl, canonical, robots, noindex, fetch errors, rich result issues, and the Search Console link to request indexing (the API cannot).",
      inputSchema: {
        site,
        urls: list(z.string().url()).describe("Full URLs on the property, up to 100"),
        languageCode: z.string().optional(),
      },
      annotations: READ,
    },
    wrap(async (a, extra) => {
      if (!a.urls.length || a.urls.length > 100) throw new Error("Pass between 1 and 100 URLs");
      const siteUrl = await gsc.resolveSite(a.site ?? a.urls[0]);
      const results = await inspectMany(gsc, siteUrl, a.urls, extra, a.languageCode);
      const bad = results.filter((x) => !x.indexed).length;
      return `**${siteUrl}** · ${results.length} URLs inspected, ${bad} not indexed\n\n${inspectionTable(results)}${requestIndexingLinks(results)}`;
    }),
  );

  reg(
    "audit_indexing",
    {
      title: "Audit indexing from sitemaps",
      description:
        "Checks sitemap pages against Google's index, riskiest first: no impressions, then impressions that recently stopped (often dropped from the index), then the least seen. Says why each is not indexed and links to request indexing.",
      inputSchema: {
        site,
        sitemapUrl: z.string().url().optional().describe("Sitemap to audit. Defaults to every sitemap submitted in Search Console."),
        inspect: z.number().int().min(0).max(300).default(25).describe("URLs to inspect (daily quota is about 2,000)"),
        all: z.boolean().optional().describe("Inspect every sitemap URL, up to 300"),
      },
      annotations: READ,
    },
    wrap(async (a, extra) => {
      const siteUrl = await gsc.resolveSite(a.site ?? a.sitemapUrl);
      const maps = a.sitemapUrl ? [a.sitemapUrl] : (await gsc.listSitemaps(siteUrl)).map((m) => m.path);
      if (!maps.length) return `**${siteUrl}** has no submitted sitemaps. Pass sitemapUrl, or submit one in Search Console.`;
      const errors: string[] = [];
      const urls = new Set<string>();
      for (const m of maps.slice(0, 10)) {
        try {
          for (const u of await gsc.sitemapUrls(m)) urls.add(u);
        } catch (e) {
          errors.push((e as Error).message);
        }
      }
      const long = await gsc.range(siteUrl, { range: "last3m" });
      const recent = await gsc.range(siteUrl, { range: "last28d" });
      const [p3, p1] = await Promise.all([long, recent].map((r) => gsc.query(siteUrl, { ...r, dimensions: ["page"], maxRows: 50_000 })));
      const imp3 = new Map(p3.map((r) => [r.keys[0], r.impressions]));
      const imp1 = new Map(p1.map((r) => [r.keys[0], r.impressions]));
      const list = [...urls].map((u) => ({ url: u, recent: imp1.get(u) ?? 0, older: imp3.get(u) ?? 0 }));
      const zero = list.filter((x) => x.older === 0);
      const stopped = list.filter((x) => x.older > 0 && x.recent === 0).sort((x, y) => y.older - x.older);
      const rest = list.filter((x) => x.recent > 0).sort((x, y) => x.recent - y.recent);
      const budget = a.all ? Math.min(300, list.length) : a.inspect;
      const queue = [...zero, ...stopped, ...rest].slice(0, budget);
      const results = queue.length ? await inspectMany(gsc, siteUrl, queue.map((x) => x.url), extra) : [];
      const byUrl = new Map(list.map((x) => [x.url, x]));
      const seenButOut = results.filter((x) => !x.indexed && (byUrl.get(x.url)?.older ?? 0) > 0);
      const notIndexed = results.filter((x) => !x.indexed);
      const skipped = list.length - queue.length;
      return [
        `**${siteUrl}** · ${maps.length} sitemap(s), ${int(urls.size)} URLs · impressions from ${long.startDate} to ${long.endDate}`,
        `${int(zero.length)} never shown in search, ${int(stopped.length)} stopped showing in the last 28 days, ${int(rest.length)} still getting impressions.`,
        errors.length ? `Could not read: ${errors.join("; ")}` : "",
        "",
        results.length
          ? `**Inspected ${results.length}, riskiest first: ${notIndexed.length} not indexed**\n\n${inspectionTable(results, { name: "impr 28d / 3m", value: (x) => `${int(byUrl.get(x.url)?.recent ?? 0)} / ${int(byUrl.get(x.url)?.older ?? 0)}` })}`
          : "Nothing inspected (inspect is 0).",
        seenButOut.length
          ? `\n**Dropped out of the index:** ${seenButOut.map((x) => x.url).join(", ")} had impressions before but ${seenButOut.length === 1 ? "is" : "are"} not indexed now. These are usually the most urgent.`
          : "",
        requestIndexingLinks(results),
        skipped > 0 ? `\n${int(skipped)} lower-risk URLs not inspected. Raise "inspect" or pass all: true to check them too.` : "",
      ]
        .filter((x) => x !== "")
        .join("\n");
    }),
  );

  reg(
    "list_sitemaps",
    {
      title: "List sitemaps",
      description: "Sitemaps submitted for a property, with when Google last read them, errors, warnings and how many URLs they list.",
      inputSchema: { site },
      annotations: READ,
    },
    wrap(async (a) => {
      const siteUrl = await gsc.resolveSite(a.site);
      const maps = await gsc.listSitemaps(siteUrl);
      if (!maps.length) return `**${siteUrl}** has no submitted sitemaps.`;
      return [
        `**${siteUrl}** · ${maps.length} sitemaps`,
        "",
        table(
          ["sitemap", "last read", "status", "errors", "warnings", "URLs"],
          maps.map((m) => [m.path, m.lastDownloaded?.slice(0, 10) ?? "never", m.isPending ? "pending" : Number(m.errors ?? 0) > 0 ? "has errors" : Number(m.warnings ?? 0) > 0 ? "warnings" : m.isSitemapsIndex ? "index ok" : "ok", m.errors ?? "0", m.warnings ?? "0", (m.contents ?? []).map((c) => `${c.submitted ?? 0} ${c.type}`).join(", ")]),
        ),
      ].join("\n");
    }),
  );

  if (!opts.writes) return;

  reg(
    "submit_sitemap",
    {
      title: "Submit a sitemap",
      description: "Submit or resubmit a sitemap to Google. Only available when GSC_ALLOW_WRITES=1.",
      inputSchema: { site, sitemapUrl: z.string().url() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    wrap(async (a) => {
      const siteUrl = await gsc.resolveSite(a.site ?? a.sitemapUrl);
      await gsc.submitSitemap(siteUrl, a.sitemapUrl);
      return `Submitted ${a.sitemapUrl} to ${siteUrl}. Google usually reads it within hours to a few days.`;
    }),
  );

  reg(
    "delete_sitemap",
    {
      title: "Remove a sitemap",
      description: "Remove a sitemap from Search Console. The file on your server is not touched. Only available when GSC_ALLOW_WRITES=1.",
      inputSchema: { site, sitemapUrl: z.string().url() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    wrap(async (a) => {
      const siteUrl = await gsc.resolveSite(a.site ?? a.sitemapUrl);
      await gsc.deleteSitemap(siteUrl, a.sitemapUrl);
      return `Removed ${a.sitemapUrl} from ${siteUrl}.`;
    }),
  );

  reg(
    "add_site",
    {
      title: "Add a property",
      description: "Add a website to Search Console. It still has to be verified in the Search Console UI before data appears. Only available when GSC_ALLOW_WRITES=1.",
      inputSchema: { siteUrl: z.string().describe('"https://example.com/" or "sc-domain:example.com"') },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    wrap(async (a) => {
      await gsc.addSite(a.siteUrl);
      return `Added ${a.siteUrl}. Verify ownership at https://search.google.com/search-console to start getting data.`;
    }),
  );

  reg(
    "delete_site",
    {
      title: "Remove a property",
      description: "Remove a property from this account's Search Console. Historical data stays with Google and comes back if re-added. Only available when GSC_ALLOW_WRITES=1. Confirm with the user first.",
      inputSchema: { site: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    wrap(async (a) => {
      const siteUrl = await gsc.resolveSite(a.site);
      await gsc.deleteSite(siteUrl);
      return `Removed ${siteUrl} from this account.`;
    }),
  );

  reg(
    "request_indexing",
    {
      title: "Ask Google to recrawl URLs",
      description:
        "Notify Google's Indexing API that URLs changed or were removed. Google only officially supports this for job posting and livestream pages; for other pages it may be ignored. Needs a service account (or OAuth with --write) that is an Owner of the property. Only available when GSC_ALLOW_WRITES=1.",
      inputSchema: { site, urls: list(z.string().url()).describe("Up to 100 URLs"), type: z.enum(["URL_UPDATED", "URL_DELETED"]).default("URL_UPDATED") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    wrap(async (a) => {
      if (!a.urls.length || a.urls.length > 100) throw new Error("Pass between 1 and 100 URLs");
      const siteUrl = await gsc.resolveSite(a.site ?? a.urls[0]);
      const results = await mapLimit(a.urls, 4, async (u) => {
        try {
          await gsc.requestIndexing(siteUrl, u, a.type);
          return [u, "sent"];
        } catch (e) {
          return [u, (e as Error).message];
        }
      });
      return `Indexing API · ${results.filter((x) => x[1] === "sent").length}/${results.length} accepted (Google has a default quota of 200 per day)\n\n${table(["url", "result"], results)}`;
    }),
  );
}

/** Rows for the requested dimension plus a CTR curve, always fitted on query rows (pages blend too many intents). */
async function rowsAndCurve(gsc: GscClient, siteUrl: string, r: DateRange, dimension: "query" | "page", f: Filter[]) {
  const queries = gsc.query(siteUrl, { ...r, dimensions: ["query"], filters: f, maxRows: 25_000 });
  const rows = dimension === "query" ? await queries : await gsc.query(siteUrl, { ...r, dimensions: [dimension], filters: f, maxRows: 25_000 });
  const fit = buildCtrCurve(await queries);
  return [rows, fit.curve, fit] as const;
}

interface Inspection {
  url: string;
  indexed: boolean;
  status: string;
  reason: string;
  crawled: string;
  problems: string;
  rich: string;
  link?: string;
}

// Search Console's raw enum values read like errors ("ROBOTS_TXT_STATE_UNSPECIFIED"
// usually just means Google has not crawled the page yet), so translate them.
const VERDICT: Record<string, string> = { PASS: "indexed", PARTIAL: "indexed with issues", NEUTRAL: "not indexed", FAIL: "error", VERDICT_UNSPECIFIED: "unknown" };
const ROBOTS: Record<string, string> = { DISALLOWED: "blocked by robots.txt" };
const FETCH: Record<string, string> = {
  SOFT_404: "soft 404 (looks empty)",
  BLOCKED_ROBOTS_TXT: "blocked by robots.txt",
  NOT_FOUND: "404 not found",
  ACCESS_DENIED: "401 access denied",
  SERVER_ERROR: "server error (5xx)",
  REDIRECT_ERROR: "redirect error",
  ACCESS_FORBIDDEN: "403 forbidden",
  BLOCKED_4XX: "4xx error",
  INTERNAL_CRAWL_ERROR: "Google crawl error",
  INVALID_URL: "invalid URL",
};
const INDEXING: Record<string, string> = {
  BLOCKED_BY_META_TAG: "noindex meta tag",
  BLOCKED_BY_HTTP_HEADER: "noindex HTTP header",
  BLOCKED_BY_ROBOTS_TXT: "blocked by robots.txt",
};

export function describeInspection(url: string, r: InspectionResult): Inspection {
  const i = r.indexStatusResult ?? {};
  const problems = new Set<string>();
  if (i.robotsTxtState && ROBOTS[i.robotsTxtState]) problems.add(ROBOTS[i.robotsTxtState]);
  if (i.pageFetchState && FETCH[i.pageFetchState]) problems.add(FETCH[i.pageFetchState]);
  if (i.indexingState && INDEXING[i.indexingState]) problems.add(INDEXING[i.indexingState]);
  if (i.googleCanonical && i.userCanonical && i.googleCanonical !== i.userCanonical) problems.add(`Google picked another canonical: ${i.googleCanonical}`);
  if (!i.lastCrawlTime) problems.add("not crawled yet");
  const richIssues = (r.richResultsResult?.detectedItems ?? []).flatMap((d) => (d.items ?? []).flatMap((it) => (it.issues ?? []).map((x) => `${d.richResultType}: ${x.issueMessage}`)));
  const indexed = i.verdict === "PASS" || i.verdict === "PARTIAL";
  return {
    url,
    indexed,
    status: VERDICT[i.verdict ?? ""] ?? i.verdict?.toLowerCase() ?? "unknown",
    reason: i.coverageState ?? "",
    crawled: i.lastCrawlTime?.slice(0, 10) ?? "never",
    problems: [...problems].join("; ") || "none",
    rich: richIssues.length ? richIssues.slice(0, 2).join("; ") : (r.richResultsResult?.detectedItems ?? []).map((d) => d.richResultType).join(", "),
    link: r.inspectionResultLink,
  };
}

async function inspectMany(gsc: GscClient, siteUrl: string, urls: string[], extra: Extra, languageCode?: string): Promise<Inspection[]> {
  let doneCount = 0;
  const token = extra._meta?.progressToken;
  return mapLimit(urls, 5, async (url) => {
    let out: Inspection;
    try {
      const { inspectionResult } = await gsc.inspect(siteUrl, url, languageCode);
      out = describeInspection(url, inspectionResult);
    } catch (e) {
      out = { url, indexed: false, status: "error", reason: (e as Error).message, crawled: "", problems: "", rich: "" };
    }
    doneCount++;
    if (token !== undefined) {
      await extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: doneCount, total: urls.length, message: `Inspected ${doneCount}/${urls.length}` } }).catch(() => {});
    }
    return out;
  });
}

function inspectionTable(results: Inspection[], extraCol?: { name: string; value: (x: Inspection) => string }): string {
  const sorted = [...results].sort((a, b) => Number(a.indexed) - Number(b.indexed));
  return table(
    ["url", "status", "reason", "last crawl", "problems", ...(extraCol ? [extraCol.name] : []), "rich results"],
    sorted.map((x) => [x.url, x.status, x.reason, x.crawled, x.problems, ...(extraCol ? [extraCol.value(x)] : []), x.rich]),
  );
}

/**
 * The Search Console API cannot request indexing (Google only allows that in
 * the web UI, apart from the Indexing API for job and livestream pages), so
 * hand over the exact inspection page where the button lives.
 */
function requestIndexingLinks(results: Inspection[]): string {
  const notIndexed = results.filter((x) => !x.indexed && x.link);
  if (!notIndexed.length) return "";
  return [
    "",
    `**To ask Google to index these**, open each link and click "Request indexing" (Google does not allow this through the API):`,
    ...notIndexed.slice(0, 25).map((x) => `- ${x.url}: ${x.link}`),
  ].join("\n");
}

async function mapLimit<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx]);
      }
    }),
  );
  return out;
}
