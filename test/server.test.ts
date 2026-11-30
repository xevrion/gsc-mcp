import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AddressInfo } from "node:net";
import { createServer } from "../src/server.js";
import { GscClient } from "../src/gsc.js";
import { demoFetch, DEMO_AUTH, DEMO_SITE } from "../src/demo.js";
import { toolFilter } from "../src/tools.js";
import { serveHttp } from "../src/http.js";

async function connect(client = new GscClient(DEMO_AUTH, demoFetch)) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const server = createServer(client);
  await server.connect(b);
  const c = new Client({ name: "test", version: "0" });
  await c.connect(a);
  return c;
}

const text = (r: any) => r.content.map((c: any) => c.text).join("\n");

beforeEach(() => {
  vi.stubEnv("GSC_DEFAULT_SITE", DEMO_SITE);
  vi.stubEnv("GSC_ALLOW_WRITES", "");
  vi.stubEnv("GSC_TOOLS", "");
  vi.stubEnv("GSC_DEMO", "");
});
afterEach(() => vi.unstubAllEnvs());

const EVERY_CALL: [string, Record<string, unknown>][] = [
  ["list_sites", {}],
  ["site_overview", {}],
  ["all_sites_overview", {}],
  ["search_analytics", { dimensions: ["query"], maxRows: 5 }],
  ["search_analytics", { dimensions: ["page", "query"], filters: [{ dimension: "page", operator: "contains", expression: "/blog/" }], maxRows: 3, format: "json" }],
  ["search_analytics", { dimensions: ["date"], format: "csv", range: "last7d" }],
  ["search_analytics", { dimensions: ["hour"], maxRows: 3 }],
  ["search_analytics", { dimensions: ["device"], countries: ["usa", "gbr"], devices: ["MOBILE"] }],
  ["compare_periods", { dimension: "query", against: "yearAgo", limit: 3 }],
  ["diagnose_traffic_drop", { range: "last3m" }],
  ["find_content_decay", {}],
  ["find_opportunities", { brand: "brewguide" }],
  ["find_opportunities", { filter: "page contains /reviews/; device = MOBILE", range: "2026-09-01..2026-09-30" }],
  ["find_low_ctr", { dimension: "query" }],
  ["find_cannibalization", {}],
  ["brand_split", {}],
  ["section_report", { depth: 2 }],
  ["page_report", { url: "https://brewguide.coffee/blog/french-press-ratio" }],
  ["analyze_queries", {}],
  ["find_anomalies", {}],
  ["update_impact", {}],
  ["page_speed", { urls: ["https://brewguide.coffee/"] }],
  ["inspect_url", { urls: ["https://brewguide.coffee/"] }],
  ["audit_indexing", { inspect: 3 }],
  ["list_sitemaps", {}],
  ["connect_account", {}],
];

describe("MCP server (demo data)", () => {
  it("lists 22 read-only tools with annotations and 5 prompts", async () => {
    const c = await connect();
    const { tools } = await c.listTools();
    expect(tools).toHaveLength(22);
    for (const t of tools) {
      expect(t.description!.length).toBeGreaterThan(40);
      expect(t.annotations?.readOnlyHint).toBe(t.name !== "connect_account");
    }
    const { prompts } = await c.listPrompts();
    expect(prompts.map((p) => p.name)).toEqual(["seo_report", "why_traffic_dropped", "quick_wins", "indexing_check", "content_refresh_plan"]);
    const p = await c.getPrompt({ name: "quick_wins", arguments: { site: "x.com", brand: "acme" } });
    expect((p.messages[0].content as any).text).toContain('brand "acme"');
  });

  it.each(EVERY_CALL)("%s %j succeeds", async (name, args) => {
    const c = await connect();
    const r = await c.callTool({ name, arguments: args });
    expect(r.isError, text(r)).toBeFalsy();
    expect(text(r).length).toBeGreaterThan(20);
    expect(text(r)).not.toMatch(/undefined|NaN|\[object Object\]/);
  });

  it("finds the problems planted in the demo site", async () => {
    const c = await connect();
    expect(text(await c.callTool({ name: "find_low_ctr", arguments: { dimension: "query" } }))).toContain("aeropress recipe");
    expect(text(await c.callTool({ name: "find_cannibalization", arguments: {} }))).toContain("best burr grinder");
    expect(text(await c.callTool({ name: "find_content_decay", arguments: {} }))).toContain("/blog/french-press-ratio");
    expect(text(await c.callTool({ name: "inspect_url", arguments: { urls: ["https://brewguide.coffee/reviews/fellow-ode-review"] } }))).toContain("Google picked another canonical");
    expect(text(await c.callTool({ name: "find_anomalies", arguments: {} }))).toMatch(/unusual day/);
    expect(text(await c.callTool({ name: "audit_indexing", arguments: {} }))).toContain("turkish-coffee-guide");
  });

  it("returns isError with a helpful message for a wrong site", async () => {
    const c = await connect();
    const r = await c.callTool({ name: "site_overview", arguments: { site: "not-mine.com" } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("sc-domain:brewguide.coffee");
  });

  it("explains a filter it cannot read", async () => {
    const c = await connect();
    const r = await c.callTool({ name: "find_opportunities", arguments: { filter: "pages has /blog/" } });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/Could not read filter/);
  });

  it("rejects bad arguments without crashing", async () => {
    const c = await connect();
    const r = await c.callTool({ name: "search_analytics", arguments: { range: "last99d" } });
    expect(r.isError).toBe(true);
    const r2 = await c.callTool({ name: "inspect_url", arguments: { urls: [] } });
    expect(r2.isError).toBe(true);
  });

  it("accepts arrays sent as JSON strings or comma lists", async () => {
    const c = await connect();
    const a = await c.callTool({ name: "search_analytics", arguments: { dimensions: '["device"]' } });
    const b = await c.callTool({ name: "search_analytics", arguments: { dimensions: "device" } });
    expect(text(a)).toContain("MOBILE");
    expect(text(b)).toContain("MOBILE");
  });

  it("sends progress notifications while inspecting", async () => {
    const c = await connect();
    const progress: number[] = [];
    await c.callTool(
      { name: "inspect_url", arguments: { urls: ["https://brewguide.coffee/", "https://brewguide.coffee/blog/moka-pot-guide", "https://brewguide.coffee/x"] } },
      undefined,
      { onprogress: (p) => progress.push(p.progress) },
    );
    expect(progress.sort()).toEqual([1, 2, 3]);
  });

  it("hides write tools unless GSC_ALLOW_WRITES is set", async () => {
    vi.stubEnv("GSC_ALLOW_WRITES", "1");
    const c = await connect();
    const names = (await c.listTools()).tools.map((t) => t.name);
    for (const w of ["submit_sitemap", "delete_sitemap", "add_site", "delete_site", "request_indexing"]) expect(names).toContain(w);
    const del = (await c.listTools()).tools.find((t) => t.name === "delete_site")!;
    expect(del.annotations?.destructiveHint).toBe(true);
  });

  it("loads only the requested tool families", async () => {
    vi.stubEnv("GSC_TOOLS", "core,find_opportunities");
    const c = await connect();
    const names = (await c.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["connect_account", "find_opportunities", "list_sites", "page_report", "query_report", "search_analytics", "site_overview"]);
    expect(toolFilter("")("anything")).toBe(true);
  });

  it("keeps the tool list small enough to be cheap in every conversation", async () => {
    const c = await connect();
    const { tools } = await c.listTools();
    const size = JSON.stringify(tools).length;
    // ~4 characters per token: all 22 tools stay under about 5.5k tokens.
    expect(size).toBeLessThan(22_000);
  });

  it("is fast: every tool on demo data in well under a second each", async () => {
    const c = await connect();
    const t0 = performance.now();
    for (const [name, args] of EVERY_CALL) await c.callTool({ name, arguments: args });
    expect(performance.now() - t0).toBeLessThan(EVERY_CALL.length * 1000);
  });
});

describe("HTTP transport", () => {
  it("serves MCP over Streamable HTTP behind a bearer token", async () => {
    vi.stubEnv("GSC_DEMO", "1");
    const http = await serveHttp({ port: 0, host: "127.0.0.1", token: "s3cret" });
    const port = (http.address() as AddressInfo).port;
    try {
      expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
      const denied = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(denied.status).toBe(401);
      const client = new Client({ name: "http-test", version: "0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: "Bearer s3cret" } } }));
      expect((await client.listTools()).tools.length).toBe(22);
      const r = await client.callTool({ name: "list_sites", arguments: {} });
      expect(text(r)).toContain("brewguide.coffee");
      await client.close();
    } finally {
      http.close();
    }
  });

  it("refuses a public interface without a token", async () => {
    await expect(serveHttp({ port: 0, host: "0.0.0.0" })).rejects.toThrow(/GSC_HTTP_TOKEN/);
  });
});
