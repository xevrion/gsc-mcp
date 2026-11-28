#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { login, logout, readStore, resolveAuth, NotConfiguredError, profileName, configDir } from "./auth.js";
import { GscClient } from "./gsc.js";
import { createServer, isDemo, VERSION } from "./server.js";
import { installInto, manualConfig, targets } from "./install.js";

const HELP = `gsc-mcp ${VERSION}  Google Search Console for Claude, Cursor and any MCP client

Usage:
  gsc-mcp setup            Guided setup: sign in with Google, then add gsc-mcp to your AI apps
  gsc-mcp demo             Add gsc-mcp to your AI apps in demo mode (fake data, no Google account)
  gsc-mcp install          Add gsc-mcp to every AI app found on this computer
      --apps <ids>         Only these, comma separated: ${targets().map((t) => t.id).join(", ")}
  gsc-mcp                  Start the MCP server on stdio (what your AI app runs)
  gsc-mcp serve --http     Serve over Streamable HTTP instead (--port 3000, --host 127.0.0.1)
  gsc-mcp tools            List every tool
  gsc-mcp run <tool> ...   Run a tool from the terminal: gsc-mcp run find_opportunities --site example.com --limit 10
  gsc-mcp auth             Sign in with Google in your browser (one time)
      --own-client         Use your own Google Cloud OAuth client (guided) instead of gsc-mcp's
      --client <file>      OAuth client JSON downloaded from Google Cloud
      --write              Also request permission to submit/remove sitemaps
      --profile <name>     Save under a named profile (for several Google accounts)
      --no-browser         Print the sign-in URL instead of opening it
  gsc-mcp status           Check the setup: credentials, properties, and which AI apps have it
  gsc-mcp logout           Forget the saved sign-in for the current profile

Environment:
  GSC_SERVICE_ACCOUNT      Service account key file path, or the JSON itself
  GSC_PROFILE              Saved profile to use (default "default")
  GSC_DEFAULT_SITE         Property used when a tool call does not name one
  GSC_ALLOW_WRITES=1       Enable tools that change things (sitemaps, properties, indexing requests)
  GSC_TOOLS                Only load some tools, e.g. "core,insights" (families: core, insights, indexing, write)
  GSC_DEMO=1               Serve realistic fake data, no Google account needed
  GSC_HTTP_TOKEN           Bearer token required by serve --http

Docs: https://github.com/xevrion/gsc-mcp`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);

  if (cmd === "--help" || cmd === "-h" || cmd === "help") return console.log(HELP);
  if (cmd === "--version" || cmd === "-v") return console.log(VERSION);

  if (cmd === "auth" || cmd === "login") {
    const res = await login({ clientFile: flag(args, "--client"), write: args.includes("--write"), profile: flag(args, "--profile"), noBrowser: args.includes("--no-browser"), ownClient: args.includes("--own-client") });
    console.log(`\nSigned in${res.email ? ` as ${res.email}` : ""}. Saved to ${res.path} (profile "${res.profile}").`);
    if (res.profile !== "default") process.env.GSC_PROFILE = res.profile;
    await printSites();
    console.log("\nNext: run `npx -y @xevrion/gsc-mcp install` to add it to your AI apps.");
    return;
  }

  if (cmd === "setup") {
    console.log(`\n  gsc-mcp ${VERSION} setup\n  Connects Google Search Console to your AI apps. Takes about a minute.\n`);
    const hasLogin = await resolveAuth().then(() => true, () => false);
    if (hasLogin) {
      console.log("Step 1/2  Google: already connected.");
      await printSites();
    } else {
      console.log("Step 1/2  Connect your Google account");
      const res = await login({ clientFile: flag(args, "--client"), write: args.includes("--write"), profile: flag(args, "--profile"), ownClient: args.includes("--own-client") });
      console.log(`\nConnected${res.email ? ` as ${res.email}` : ""}.`);
      await printSites();
    }
    console.log("\nStep 2/2  Add it to your AI apps");
    reportInstall(installInto(clientIds(args)));
    console.log(`\nDone. Restart your AI app, then ask it: "How is my site doing on Google?"\n`);
    return;
  }

  if (cmd === "run" || cmd === "tools") {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const [a, b] = InMemoryTransport.createLinkedPair();
    const server = createServer();
    await server.connect(b);
    const client = new Client({ name: "gsc-mcp-cli", version: VERSION });
    await client.connect(a);
    if (cmd === "tools" || !args[0]) {
      const { tools } = await client.listTools();
      for (const t of tools) console.log(`${t.name.padEnd(24)} ${(t.description ?? "").split(". ")[0]}`);
      console.log(`\nRun one: gsc-mcp run site_overview --site example.com --range last28d`);
    } else {
      const res = await client.callTool({ name: args[0], arguments: parseArgs(args.slice(1)) });
      for (const c of res.content as { type: string; text?: string }[]) if (c.text) console.log(c.text);
      if (res.isError) process.exitCode = 1;
    }
    await client.close();
    return;
  }

  if (cmd === "install") {
    reportInstall(installInto(clientIds(args), args.includes("--demo") ? { GSC_DEMO: "1" } : {}));
    return;
  }

  if (cmd === "demo") {
    console.log("Adding gsc-mcp in demo mode: it serves a realistic made-up coffee blog, so you can try every tool without a Google account.\n");
    reportInstall(installInto(clientIds(args), { GSC_DEMO: "1" }));
    console.log(`\nRestart your AI app and ask: "Why did my traffic drop?" When you are ready for real data, run: npx -y @xevrion/gsc-mcp setup\n`);
    return;
  }

  if (cmd === "status" || cmd === "whoami" || cmd === "doctor") {
    console.log(`gsc-mcp ${VERSION} on Node ${process.version}${Number(process.versions.node.split(".")[0]) < 20 ? "  (Node 20 or newer is required)" : ""}`);
    if (isDemo()) console.log("Demo mode is on (GSC_DEMO=1). Serving synthetic data.");
    const profiles = Object.keys(readStore().profiles);
    console.log(`Config folder: ${configDir()}`);
    if (profiles.length) console.log(`Saved Google accounts: ${profiles.join(", ")} (active: ${profileName()})`);
    await printSites();
    const found = targets().filter((t) => t.detected);
    console.log(`\nAI apps found: ${found.map((t) => t.label).join(", ") || "none"}`);
    return;
  }

  if (cmd === "logout") {
    const name = flag(args, "--profile") ?? profileName();
    console.log(logout(name) ? `Removed profile "${name}".` : `No saved profile "${name}".`);
    return;
  }

  if (cmd && cmd !== "serve") {
    console.error(`Unknown command "${cmd}"\n\n${HELP}`);
    process.exit(2);
  }

  if (args.includes("--http")) {
    const { serveHttp } = await import("./http.js");
    await serveHttp({ port: Number(flag(args, "--port") ?? process.env.PORT ?? 3000), host: flag(args, "--host") ?? process.env.HOST ?? "127.0.0.1", token: process.env.GSC_HTTP_TOKEN });
    return;
  }

  const server = createServer();
  await server.connect(new StdioServerTransport());
  console.error(`gsc-mcp ${VERSION} running on stdio${isDemo() ? " (demo mode)" : ""}`);
}

/** `--site x --limit 5 --dimensions query,page` or a single JSON object. Numbers and booleans are coerced. */
function parseArgs(argv: string[]): Record<string, unknown> {
  if (argv.length === 1 && argv[0].trim().startsWith("{")) return JSON.parse(argv[0]);
  const out: Record<string, unknown> = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i].replace(/^--/, "");
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      out[k] = true;
      continue;
    }
    i++;
    out[k] = /^-?\d+(\.\d+)?$/.test(next) ? Number(next) : next === "true" ? true : next === "false" ? false : next.startsWith("[") || next.startsWith("{") ? JSON.parse(next) : next;
  }
  return out;
}

function clientIds(args: string[]): string[] | "detected" {
  const v = flag(args, "--apps");
  return v ? v.split(",").map((x) => x.trim()) : "detected";
}

function reportInstall(results: ReturnType<typeof installInto>) {
  if (!results.length) {
    console.log("No AI apps found automatically. Add this to your app's MCP settings:\n");
    console.log(manualConfig());
    return;
  }
  for (const r of results) console.log(`  ${r.ok ? "✓" : "✗"} ${r.label.padEnd(15)} ${r.where}`);
}

async function printSites() {
  try {
    const auth = await resolveAuth();
    console.log(`Using ${auth.method}`);
    const sites = await new GscClient(auth).listSites();
    console.log(sites.length ? `\n${sites.length} properties:\n${sites.map((s) => `  ${s.siteUrl}  (${s.permissionLevel})`).join("\n")}` : "\nThis account has no Search Console properties yet.");
  } catch (e) {
    console.log(e instanceof NotConfiguredError ? e.message : `Could not reach Search Console: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
