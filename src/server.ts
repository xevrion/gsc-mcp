import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { readFileSync } from "node:fs";
import { LazyAuth, writesEnabled } from "./auth.js";
import { GscClient } from "./gsc.js";
import { registerTools } from "./tools.js";
import { registerPrompts } from "./prompts.js";
import { demoFetch, DEMO_AUTH, DEMO_SITE } from "./demo.js";

export const VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

export function isDemo(): boolean {
  return /^(1|true|yes)$/i.test(process.env.GSC_DEMO ?? "");
}

export function createServer(client?: GscClient): McpServer {
  const demo = isDemo();
  if (demo) process.env.GSC_DEFAULT_SITE ??= DEMO_SITE;
  const auth = new LazyAuth();
  const gsc = client ?? (demo ? new GscClient(DEMO_AUTH, demoFetch) : new GscClient(auth));
  const server = new McpServer(
    { name: "gsc-mcp", version: VERSION },
    {
      instructions:
        "Google Search Console data for the user's own sites. Start with site_overview for 'how is my site doing', diagnose_traffic_drop for drops, and the find_* tools for recommendations. " +
        "If a tool says Search Console is not connected, call connect_account. Only report numbers the tools return, and say which date range they cover. Position is an impression-weighted average. Date presets end on the newest day Google has finalized." +
        (demo ? " DEMO MODE: all data is synthetic, for the fictional site sc-domain:brewguide.coffee." : ""),
    },
  );
  registerTools(server, gsc, { writes: writesEnabled() && !demo, auth: client ? undefined : auth, demo });
  registerPrompts(server);
  return server;
}

