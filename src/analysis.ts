import type { Row } from "./gsc.js";

// Rough organic CTR by position, used only where a site has too little data of
// its own at that position to trust.
const FALLBACK_CTR = [0, 0.28, 0.155, 0.1, 0.07, 0.053, 0.04, 0.032, 0.026, 0.021, 0.018];
const MIN_ROW_IMPRESSIONS = 20;
const PRIOR_WEIGHT = 20;

export type CtrCurve = (position: number) => number;

export function fallbackCtr(position: number): number {
  const p = Math.max(1, Math.round(position));
  if (p < FALLBACK_CTR.length) return FALLBACK_CTR[p];
  return Math.max(0.002, FALLBACK_CTR[10] * Math.pow(0.8, p - 10));
}

/**
 * Builds a CTR-by-position curve from the site's own query rows, so "expected
 * CTR" reflects this site's SERP features and brand strength rather than an
 * industry table.
 *
 * Two layers keep it robust on small sites, where a handful of weak rows can be
 * most of a position bucket: a site-wide factor (median of each row's CTR over
 * the industry curve) sets the prior, and each bucket's median is blended with
 * that prior in proportion to how many rows back it.
 */
export function buildCtrCurve(rows: Row[]): { curve: CtrCurve; siteFactor: number; personalized: number[] } {
  const usable = rows.filter((r) => r.impressions >= MIN_ROW_IMPRESSIONS && r.position >= 1 && r.position <= 20);
  const siteFactor = usable.length >= 10 ? clamp(median(usable.map((r) => r.ctr / fallbackCtr(r.position))), 0.25, 3) : 1;
  const buckets = new Map<number, number[]>();
  for (const r of usable) {
    const p = Math.round(r.position);
    const b = buckets.get(p) ?? [];
    b.push(r.ctr);
    buckets.set(p, b);
  }
  const table = new Map<number, number>();
  for (let p = 1; p <= 20; p++) {
    const prior = fallbackCtr(p) * siteFactor;
    const b = buckets.get(p);
    const n = b?.length ?? 0;
    table.set(p, n ? (n * median(b!) + PRIOR_WEIGHT * prior) / (n + PRIOR_WEIGHT) : prior);
  }
  // A real curve never rises with position; clamp noisy buckets to keep it sane.
  for (let p = 2; p <= 20; p++) table.set(p, Math.min(table.get(p)!, table.get(p - 1)!));
  return {
    curve: (position) => {
      const p = Math.max(1, Math.round(position));
      return p <= 20 ? table.get(p)! : fallbackCtr(p) * siteFactor;
    },
    siteFactor,
    personalized: [...buckets.entries()].filter(([, b]) => b.length >= PRIOR_WEIGHT).map(([p]) => p).sort((a, b) => a - b),
  };
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export interface Opportunity {
  key: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
  potentialClicks: number;
}

export function strikingDistance(
  rows: Row[],
  curve: CtrCurve,
  opts: { minPosition: number; maxPosition: number; minImpressions: number; targetPosition: number },
): Opportunity[] {
  const targetCtr = curve(opts.targetPosition);
  return rows
    .filter((r) => r.position >= opts.minPosition && r.position <= opts.maxPosition && r.impressions >= opts.minImpressions)
    .map((r) => ({
      key: r.keys[0],
      clicks: r.clicks,
      impressions: r.impressions,
      ctr: r.ctr,
      position: r.position,
      potentialClicks: Math.max(0, Math.round(r.impressions * targetCtr - r.clicks)),
    }))
    .sort((a, b) => b.potentialClicks - a.potentialClicks);
}

export interface CtrGap extends Opportunity {
  expectedCtr: number;
}

export function lowCtr(
  rows: Row[],
  curve: CtrCurve,
  opts: { maxPosition: number; minImpressions: number; threshold: number },
): CtrGap[] {
  return rows
    .filter((r) => r.position <= opts.maxPosition && r.impressions >= opts.minImpressions)
    .map((r) => {
      const expectedCtr = curve(r.position);
      return {
        key: r.keys[0],
        clicks: r.clicks,
        impressions: r.impressions,
        ctr: r.ctr,
        position: r.position,
        expectedCtr,
        potentialClicks: Math.max(0, Math.round(r.impressions * expectedCtr - r.clicks)),
      };
    })
    .filter((r) => r.ctr < r.expectedCtr * opts.threshold)
    .sort((a, b) => b.potentialClicks - a.potentialClicks);
}

export interface CannibalGroup {
  query: string;
  impressions: number;
  clicks: number;
  topShare: number;
  /** 1 - Herfindahl index of impression shares: 0 means one page owns the query, higher means more split. */
  conflict: number;
  pages: { page: string; clicks: number; impressions: number; position: number; share: number }[];
}

/** Expects rows with keys [query, page]. */
export function cannibalization(rows: Row[], opts: { minImpressions: number; minShare: number }): CannibalGroup[] {
  const byQuery = new Map<string, Row[]>();
  for (const r of rows) {
    const list = byQuery.get(r.keys[0]) ?? [];
    list.push(r);
    byQuery.set(r.keys[0], list);
  }
  const groups: CannibalGroup[] = [];
  for (const [query, list] of byQuery) {
    // site: and inurl: searches are the owner poking at their own site, not demand.
    if (/^(site|inurl|intitle|cache|related):/i.test(query)) continue;
    const impressions = sum(list, "impressions");
    if (impressions < opts.minImpressions) continue;
    const pages = list
      .map((r) => ({ page: r.keys[1], clicks: r.clicks, impressions: r.impressions, position: r.position, share: r.impressions / impressions }))
      .filter((p) => p.share >= opts.minShare)
      .sort((a, b) => b.impressions - a.impressions);
    if (pages.length < 2) continue;
    const conflict = 1 - pages.reduce((a, p) => a + p.share * p.share, 0);
    groups.push({ query, impressions, clicks: sum(list, "clicks"), topShare: pages[0].share, conflict, pages });
  }
  return groups.sort((a, b) => b.impressions * b.conflict - a.impressions * a.conflict);
}

export interface Change {
  key: string;
  clicks: number;
  prevClicks: number;
  clicksDelta: number;
  clicksPct: number | null;
  impressions: number;
  prevImpressions: number;
  position: number;
  prevPosition: number;
}

export function compareRows(current: Row[], previous: Row[]): Change[] {
  const prev = new Map(previous.map((r) => [r.keys.join(" | "), r]));
  const cur = new Map(current.map((r) => [r.keys.join(" | "), r]));
  const keys = new Set([...cur.keys(), ...prev.keys()]);
  const out: Change[] = [];
  for (const key of keys) {
    const c = cur.get(key);
    const p = prev.get(key);
    const clicks = c?.clicks ?? 0;
    const prevClicks = p?.clicks ?? 0;
    out.push({
      key,
      clicks,
      prevClicks,
      clicksDelta: clicks - prevClicks,
      clicksPct: prevClicks ? (clicks - prevClicks) / prevClicks : null,
      impressions: c?.impressions ?? 0,
      prevImpressions: p?.impressions ?? 0,
      position: c?.position ?? 0,
      prevPosition: p?.position ?? 0,
    });
  }
  return out;
}

function sum(rows: Row[], k: "clicks" | "impressions"): number {
  return rows.reduce((a, r) => a + r[k], 0);
}

export interface Fit {
  slope: number;
  intercept: number;
  r2: number;
}

export function linearFit(ys: number[]): Fit {
  const n = ys.length;
  if (n < 2) return { slope: 0, intercept: ys[0] ?? 0, r2: 0 };
  const mx = (n - 1) / 2;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  ys.forEach((y, x) => {
    sxy += (x - mx) * (y - my);
    sxx += (x - mx) ** 2;
    syy += (y - my) ** 2;
  });
  const slope = sxx ? sxy / sxx : 0;
  return { slope, intercept: my - slope * mx, r2: syy ? (sxy * sxy) / (sxx * syy) : 0 };
}

export interface Decay {
  key: string;
  series: number[];
  peak: number;
  latest: number;
  change: number;
  r2: number;
  positionChange: number;
  cause: "ranking" | "ctr" | "demand";
}

/**
 * Pages whose clicks trend down across consecutive periods. A least-squares fit
 * with a confidence floor separates real decline from one noisy month.
 */
export function contentDecay(
  periods: Row[][],
  opts: { minClicks: number; minDecline: number; minR2: number },
): Decay[] {
  const keys = new Set(periods.flatMap((p) => p.map((r) => r.keys[0])));
  const maps = periods.map((p) => new Map(p.map((r) => [r.keys[0], r])));
  const out: Decay[] = [];
  for (const key of keys) {
    const rows = maps.map((m) => m.get(key));
    const series = rows.map((r) => r?.clicks ?? 0);
    const half = Math.max(1, Math.floor(series.length / 2));
    const early = avg(series.slice(0, half));
    const late = avg(series.slice(-half));
    if (early < opts.minClicks) continue;
    const change = (late - early) / early;
    if (change > -opts.minDecline) continue;
    const fit = linearFit(series);
    if (fit.slope >= 0 || fit.r2 < opts.minR2) continue;
    const first = rows.find(Boolean)!;
    const last = [...rows].reverse().find(Boolean);
    const positionChange = last ? last.position - first.position : 0;
    const ctrChange = last && first.ctr ? (last.ctr - first.ctr) / first.ctr : 0;
    const imprChange = last && first.impressions ? (last.impressions - first.impressions) / first.impressions : -1;
    const cause = positionChange > 1.5 ? "ranking" : ctrChange < -0.25 && imprChange > -0.15 ? "ctr" : "demand";
    out.push({ key, series, peak: Math.max(...series), latest: series[series.length - 1], change, r2: fit.r2, positionChange, cause });
  }
  return out.sort((a, b) => (b.peak - b.latest) - (a.peak - a.latest));
}

export interface DropAttribution {
  key: string;
  clicksDelta: number;
  reason: "lost" | "ranking" | "ctr" | "demand" | "new";
  detail: string;
}

/**
 * Splits each row's click change into the most likely cause: it vanished,
 * it ranks worse, it ranks the same but gets clicked less, or fewer people search.
 */
export function attributeChanges(current: Row[], previous: Row[]): DropAttribution[] {
  const cur = new Map(current.map((r) => [r.keys.join(" | "), r]));
  const out: DropAttribution[] = [];
  for (const p of previous) {
    const key = p.keys.join(" | ");
    const c = cur.get(key);
    cur.delete(key);
    if (!c) {
      out.push({ key, clicksDelta: -p.clicks, reason: "lost", detail: `no impressions any more (was pos ${p.position.toFixed(1)})` });
      continue;
    }
    const delta = c.clicks - p.clicks;
    const posDiff = c.position - p.position;
    const ctrRatio = p.ctr ? c.ctr / p.ctr : 1;
    const imprRatio = p.impressions ? c.impressions / p.impressions : 1;
    let reason: DropAttribution["reason"];
    if (posDiff >= 1 || (p.position <= 3 && posDiff >= 0.5)) reason = "ranking";
    else if (ctrRatio < 0.75 && imprRatio > 0.8) reason = "ctr";
    else reason = "demand";
    const detail =
      reason === "ranking"
        ? `position ${p.position.toFixed(1)} → ${c.position.toFixed(1)}`
        : reason === "ctr"
          ? `CTR ${(p.ctr * 100).toFixed(1)}% → ${(c.ctr * 100).toFixed(1)}% at a similar position`
          : `impressions ${Math.round(p.impressions)} → ${Math.round(c.impressions)}`;
    out.push({ key, clicksDelta: delta, reason, detail });
  }
  for (const [key, c] of cur) out.push({ key, clicksDelta: c.clicks, reason: "new", detail: `new, pos ${c.position.toFixed(1)}` });
  return out;
}

/** Finds the single day where the mean of a daily series shifts the most. */
export function changePoint(series: { date: string; value: number }[]): { date: string; before: number; after: number } | null {
  if (series.length < 14) return null;
  let best: { idx: number; score: number } | null = null;
  const total = series.reduce((a, s) => a + s.value, 0);
  let left = 0;
  for (let i = 7; i <= series.length - 7; i++) {
    left = series.slice(0, i).reduce((a, s) => a + s.value, 0);
    const mBefore = left / i;
    const mAfter = (total - left) / (series.length - i);
    const score = Math.abs(mAfter - mBefore) * Math.sqrt((i * (series.length - i)) / series.length);
    if (!best || score > best.score) best = { idx: i, score };
  }
  if (!best) return null;
  const before = avg(series.slice(0, best.idx).map((s) => s.value));
  const after = avg(series.slice(best.idx).map((s) => s.value));
  if (Math.abs(after - before) / Math.max(1, before) < 0.1) return null;
  return { date: series[best.idx].date, before, after };
}

/**
 * Groups page rows into site sections by the first N path segments. Pass
 * withHost for domain properties that span subdomains, so docs.example.com/
 * and example.com/ stay apart.
 */
export function sectionOf(url: string, depth: number, withHost = false): string {
  try {
    const u = new URL(url);
    const host = withHost ? u.hostname.replace(/^www\./, "") : "";
    const parts = u.pathname.split("/").filter(Boolean);
    if (!parts.length) return `${host}/ (home)`;
    const dirs = parts.length > depth || u.pathname.endsWith("/") ? parts.slice(0, depth) : parts.slice(0, Math.max(0, Math.min(depth, parts.length - 1)));
    return dirs.length ? `${host}/${dirs.join("/")}/` : `${host}/ (top-level pages)`;
  } catch {
    return url;
  }
}

export function rollup(rows: Row[], keyFn: (r: Row) => string): Row[] {
  const m = new Map<string, { clicks: number; impressions: number; posSum: number; n: number }>();
  for (const r of rows) {
    const k = keyFn(r);
    const g = m.get(k) ?? { clicks: 0, impressions: 0, posSum: 0, n: 0 };
    g.clicks += r.clicks;
    g.impressions += r.impressions;
    g.posSum += r.position * r.impressions;
    g.n++;
    m.set(k, g);
  }
  return [...m.entries()]
    .map(([k, g]) => ({ keys: [k, String(g.n)], clicks: g.clicks, impressions: g.impressions, ctr: g.impressions ? g.clicks / g.impressions : 0, position: g.impressions ? g.posSum / g.impressions : 0 }))
    .sort((a, b) => b.clicks - a.clicks);
}

function avg(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}

// ---------------------------------------------------------------- query intent

export type Intent = "branded" | "question" | "comparison" | "commercial" | "local" | "transactional" | "informational";

const QUESTION = /^(who|what|whats|what's|why|how|when|where|which|can|could|does|do|did|is|are|was|should|will|would)\b|\?$/i;
const COMPARISON = /\b(vs\.?|versus|or|compared? to|comparison|difference between|alternative(s)? to|better than)\b/i;
const COMMERCIAL = /\b(best|top \d*|review(s)?|rated|cheap(est)?|affordable|budget|under \$?\d+|price(s)?|pricing|cost|worth it)\b/i;
const TRANSACTIONAL = /\b(buy|order|deal(s)?|discount|coupon|promo|sale|shop|subscription|free trial|download|sign ?up)\b/i;
const LOCAL = /\b(near me|nearby|open now|in [a-z]+ (city|area)|directions)\b/i;

export function classifyQuery(q: string, brand?: RegExp): Intent {
  if (brand?.test(q)) return "branded";
  if (LOCAL.test(q)) return "local";
  if (TRANSACTIONAL.test(q)) return "transactional";
  if (COMPARISON.test(q)) return "comparison";
  if (QUESTION.test(q)) return "question";
  if (COMMERCIAL.test(q)) return "commercial";
  return "informational";
}

/**
 * Long, sentence-like searches are how people type into AI Mode and how AI
 * Overviews get triggered; Search Console folds them into ordinary web data.
 */
export function isConversational(q: string): boolean {
  const words = q.trim().split(/\s+/).length;
  if (LOCAL.test(q)) return false;
  return words >= 8 || (words >= 6 && QUESTION.test(q)) || (words >= 5 && /\b(i|my|i'm|im|should i|can i|do i|is it)\b/i.test(q));
}

const STOP = new Set(
  "a an the and or of for to in on at by with from is are was be how what why when where which who can do does i my me you your it this that vs best near not no without into about".split(" "),
);

export interface Cluster {
  topic: string;
  queries: number;
  clicks: number;
  impressions: number;
  position: number;
  examples: string[];
}

/** Groups queries under their most significant shared word (by impressions), a cheap and surprisingly readable topic map. */
export function clusterQueries(rows: Row[], max = 15): Cluster[] {
  const tokenImpr = new Map<string, number>();
  const df = new Map<string, number>();
  const tokens = rows.map((r) => {
    const t = [...new Set(r.keys[0].toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2 && !STOP.has(w) && !/^\d+$/.test(w)))];
    for (const w of t) {
      tokenImpr.set(w, (tokenImpr.get(w) ?? 0) + r.impressions);
      df.set(w, (df.get(w) ?? 0) + 1);
    }
    return t;
  });
  // Weight each word by sqrt(impressions) times inverse document frequency, so words
  // in nearly every query ("coffee" on a coffee site) fade out on their own.
  // A word only one query uses cannot name a group.
  const n = rows.length;
  const score = (w: string) => ((df.get(w) ?? 0) < 2 ? -1 : Math.sqrt(tokenImpr.get(w) ?? 0) * Math.log((n + 1) / (df.get(w) ?? 1)));
  const groups = new Map<string, { rows: Row[] }>();
  rows.forEach((r, i) => {
    const t = tokens[i].filter((w) => score(w) > 0);
    if (!t.length) return;
    const topic = t.reduce((a, b) => (score(b) > score(a) ? b : a));
    const g = groups.get(topic) ?? { rows: [] };
    g.rows.push(r);
    groups.set(topic, g);
  });
  return [...groups.entries()]
    .map(([topic, g]) => {
      const impressions = g.rows.reduce((a, r) => a + r.impressions, 0);
      return {
        topic,
        queries: g.rows.length,
        clicks: g.rows.reduce((a, r) => a + r.clicks, 0),
        impressions,
        position: impressions ? g.rows.reduce((a, r) => a + r.position * r.impressions, 0) / impressions : 0,
        examples: [...g.rows].sort((a, b) => b.impressions - a.impressions).slice(0, 3).map((r) => r.keys[0]),
      };
    })
    .filter((c) => c.queries >= 2)
    .sort((a, b) => b.impressions - a.impressions)
    .slice(0, max);
}

// ---------------------------------------------------------------- anomalies

export interface Anomaly {
  date: string;
  value: number;
  expected: number;
  z: number;
}

/**
 * Flags days that break from the same weekday over the previous four weeks.
 * Comparing like with like removes the weekly cycle that makes plain z-scores
 * cry wolf every weekend.
 */
export function anomalies(series: { date: string; value: number }[], threshold = 2.5): Anomaly[] {
  const out: Anomaly[] = [];
  for (let i = 28; i < series.length; i++) {
    const peers = [7, 14, 21, 28].map((k) => series[i - k].value);
    const mean = peers.reduce((a, b) => a + b, 0) / peers.length;
    const sd = Math.sqrt(peers.reduce((a, b) => a + (b - mean) ** 2, 0) / (peers.length - 1));
    // Floor the spread so tiny, very steady series do not flag every wobble.
    const spread = Math.max(sd, mean * 0.08, 3);
    const z = (series[i].value - mean) / spread;
    if (Math.abs(z) >= threshold) out.push({ date: series[i].date, value: series[i].value, expected: mean, z });
  }
  return out;
}

// ---------------------------------------------------------------- update impact

export interface UpdateImpact {
  name: string;
  begin: string;
  end?: string;
  before: number;
  after: number;
  change: number;
  posBefore: number;
  posAfter: number;
}

/** Average daily clicks in the two weeks before an update started against the two weeks after it finished rolling out. */
export function updateImpact(days: Row[], updates: { name: string; begin: string; end?: string }[], windowDays = 14): UpdateImpact[] {
  const byDate = new Map(days.map((d) => [d.keys[0], d]));
  const shift = (date: string, n: number) => new Date(Date.parse(date + "T00:00:00Z") + n * 86_400_000).toISOString().slice(0, 10);
  const window = (from: string, n: number) => Array.from({ length: n }, (_, i) => byDate.get(shift(from, i))).filter((r): r is Row => !!r);
  const out: UpdateImpact[] = [];
  for (const u of updates) {
    const before = window(shift(u.begin, -windowDays), windowDays);
    const after = window(shift(u.end ?? shift(u.begin, windowDays), 1), windowDays);
    if (before.length < windowDays / 2 || after.length < windowDays / 2) continue;
    const avgClicks = (rs: Row[]) => rs.reduce((a, r) => a + r.clicks, 0) / rs.length;
    const avgPos = (rs: Row[]) => {
      const imp = rs.reduce((a, r) => a + r.impressions, 0);
      return imp ? rs.reduce((a, r) => a + r.position * r.impressions, 0) / imp : 0;
    };
    const b = avgClicks(before);
    const a = avgClicks(after);
    out.push({ name: u.name, begin: u.begin, end: u.end, before: b, after: a, change: b ? (a - b) / b : 0, posBefore: avgPos(before), posAfter: avgPos(after) });
  }
  return out;
}

// ---------------------------------------------------------------- brand typos

/** Edit distance counting a swap of two neighbouring letters as one edit (optimal string alignment). */
export function editDistance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

/**
 * Finds misspellings of a brand name in real queries ("hachzip", "hashzip" for
 * hatchzip). Words and two-word joins within one edit (two for names of seven
 * or more letters) count. Names under five letters are skipped: too many real
 * words sit that close to them.
 */
export function brandTypos(queries: string[], brand: string): string[] {
  const name = brand.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (name.length < 5) return [];
  const limit = name.length >= 7 ? 2 : 1;
  const found = new Set<string>();
  for (const q of queries) {
    const words = q.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const candidates = [...words, ...words.slice(1).map((w, i) => words[i] + w)];
    for (const c of candidates) {
      if (c === name || c.includes(name) || Math.abs(c.length - name.length) > limit) continue;
      if (c[0] !== name[0] && c.at(-1) !== name.at(-1)) continue;
      if (editDistance(c, name) <= limit) found.add(c);
    }
  }
  return [...found].sort();
}
