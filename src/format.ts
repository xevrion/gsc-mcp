export type Cell = string | number | null | undefined;

export function int(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

export function pct(n: number | null | undefined, digits = 1): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "-";
  return `${(n * 100).toFixed(digits)}%`;
}

export function signedPct(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return "new";
  return `${n >= 0 ? "+" : ""}${(n * 100).toFixed(1)}%`;
}

export function signed(n: number): string {
  return `${n >= 0 ? "+" : ""}${int(n)}`;
}

export function pos(n: number): string {
  return n ? n.toFixed(1) : "-";
}

// Markdown tables are compact, readable to humans, and cost far fewer tokens
// than the equivalent JSON once rows run into the hundreds.
export function table(headers: string[], rows: Cell[][]): string {
  if (!rows.length) return "_No rows._";
  const esc = (c: Cell) => String(c ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
  const head = [...headers];
  const body = rows.map((r) => r.map(esc));
  // When every URL in a column shares one origin, say it once in the header.
  head.forEach((_, col) => {
    const cells = body.map((r) => r[col]).filter(Boolean);
    const origin = commonOrigin(cells);
    if (!origin || cells.length < 2) return;
    head[col] = `${head[col]} (on ${origin})`;
    for (const r of body) if (r[col]?.startsWith(origin)) r[col] = r[col].slice(origin.length) || "/";
  });
  return [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...body.map((r) => `| ${r.join(" | ")} |`)].join("\n");
}

function commonOrigin(cells: string[]): string | null {
  let origin: string | null = null;
  for (const c of cells) {
    const m = c.match(/^https?:\/\/[^/\s]+/);
    if (!m || (origin && m[0] !== origin)) return null;
    origin = m[0];
  }
  return origin;
}

export function delta(cur: number, prev: number): string {
  if (!prev) return cur ? "new" : "-";
  return signedPct((cur - prev) / prev);
}
