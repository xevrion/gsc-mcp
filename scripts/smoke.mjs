// Starts the built server over stdio in demo mode and calls every tool.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({ command: process.execPath, args: ["dist/index.js"], env: { ...process.env, GSC_DEMO: "1" }, stderr: "pipe" });
const client = new Client({ name: "smoke", version: "0" });
await client.connect(transport);
const { tools } = await client.listTools();
const { prompts } = await client.listPrompts();
console.log(`${tools.length} tools: ${tools.map((t) => t.name).join(", ")}`);
console.log(`${prompts.length} prompts: ${prompts.map((p) => p.name).join(", ")}\n`);

const calls = process.argv[2] ? JSON.parse(process.argv[2]) : [
  ["list_sites", {}],
  ["site_overview", {}],
  ["all_sites_overview", {}],
  ["search_analytics", { site: "brewguide.coffee", dimensions: ["query"], maxRows: 5 }],
  ["search_analytics", { dimensions: "[\"device\"]", countries: ["usa", "gbr"] }],
  ["search_analytics", { dimensions: ["hour"], maxRows: 5 }],
  ["compare_periods", { dimension: "page", limit: 5 }],
  ["diagnose_traffic_drop", { range: "last3m" }],
  ["find_content_decay", {}],
  ["find_opportunities", { limit: 8, brand: "brewguide|brew guide" }],
  ["find_low_ctr", { limit: 5 }],
  ["find_cannibalization", { limit: 3 }],
  ["brand_split", {}],
  ["section_report", {}],
  ["inspect_url", { urls: ["https://brewguide.coffee/blog/old-iced-coffee-post-2021", "https://brewguide.coffee/reviews/fellow-ode-review"] }],
  ["audit_indexing", { inspect: 5 }],
  ["list_sitemaps", {}],
  ["page_report", { url: "https://brewguide.coffee/blog/french-press-ratio" }],
  ["analyze_queries", {}],
  ["find_anomalies", {}],
  ["update_impact", {}],
  ["page_speed", { urls: ["https://brewguide.coffee/"] }],
  ["find_opportunities", { filter: "page contains /reviews/" }],
  ["connect_account", {}],
  ["site_overview", { site: "nope.com", expectError: true }],
];
let failures = 0;
for (const [name, { expectError, ...args }] of calls) {
  const t0 = Date.now();
  const res = await client.callTool({ name, arguments: args });
  const text = res.content.map((c) => c.text).join("\n");
  if (!!res.isError !== !!expectError) failures++;
  console.log(`\n━━━ ${name} ${JSON.stringify(args)} (${Date.now() - t0}ms${res.isError ? ", isError" : ""}) ━━━\n${text}`);
}
await client.close();
console.log(`\n${calls.length} calls, ${failures} unexpected results`);
process.exit(failures ? 1 : 0);
