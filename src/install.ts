import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

export const PACKAGE = "@xevrion/gsc-mcp";
const NAME = "search-console";

export interface ClientTarget {
  id: string;
  label: string;
  /** Config file, or null for clients configured through their own CLI. */
  path: string | null;
  detected: boolean;
  install(env: Record<string, string>): string;
}

function home(): string {
  return process.env.GSC_MCP_HOME || homedir();
}

function appData(): string {
  const h = home();
  if (process.platform === "darwin") return join(h, "Library", "Application Support");
  if (process.platform === "win32") return process.env.GSC_MCP_HOME ? join(h, "AppData", "Roaming") : process.env.APPDATA || join(h, "AppData", "Roaming");
  return process.env.XDG_CONFIG_HOME && !process.env.GSC_MCP_HOME ? process.env.XDG_CONFIG_HOME : join(h, ".config");
}

/**
 * GUI apps like Claude Desktop do not inherit the shell PATH, so a bare "npx"
 * fails for nvm/volta/homebrew users. Point at the npx next to the running node.
 */
export function npxCommand(): string {
  const local = join(dirname(process.execPath), process.platform === "win32" ? "npx.cmd" : "npx");
  return existsSync(local) ? local : "npx";
}

function serverEntry(env: Record<string, string>, absolute: boolean) {
  return { command: absolute ? npxCommand() : "npx", args: ["-y", PACKAGE], ...(Object.keys(env).length ? { env } : {}) };
}

function readJson(path: string): Record<string, any> {
  if (!existsSync(path)) return {};
  const raw = readFileSync(path, "utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${path} is not valid JSON, so it was left untouched. Fix or remove it and run setup again.`);
  }
}

function writeJson(path: string, data: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) copyFileSync(path, `${path}.bak`);
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n");
}

function jsonTarget(id: string, label: string, path: string, opts: { key?: string; absolute?: boolean; vscode?: boolean; detectDir?: string } = {}): ClientTarget {
  const key = opts.key ?? "mcpServers";
  return {
    id,
    label,
    path,
    detected: existsSync(opts.detectDir ?? dirname(path)),
    install(env) {
      const cfg = readJson(path);
      cfg[key] ??= {};
      const entry = serverEntry(env, opts.absolute ?? false);
      cfg[key][NAME] = opts.vscode ? { type: "stdio", ...entry } : entry;
      writeJson(path, cfg);
      return path;
    },
  };
}

function hasCli(bin: string): boolean {
  const r = spawnSync(process.platform === "win32" ? "where" : "which", [bin], { stdio: "ignore" });
  return r.status === 0;
}

export function targets(): ClientTarget[] {
  const h = home();
  const ad = appData();
  const list: ClientTarget[] = [
    {
      id: "claude-code",
      label: "Claude Code",
      path: null,
      detected: !process.env.GSC_MCP_HOME && hasCli("claude"),
      install(env) {
        spawnSync("claude", ["mcp", "remove", "--scope", "user", NAME], { stdio: "ignore" });
        const envArgs = Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
        const r = spawnSync("claude", ["mcp", "add", "--scope", "user", ...envArgs, NAME, "--", "npx", "-y", PACKAGE], { encoding: "utf8" });
        if (r.status !== 0) throw new Error((r.stderr || r.stdout || "claude mcp add failed").trim());
        return "claude mcp add --scope user";
      },
    },
    jsonTarget("claude-desktop", "Claude Desktop", join(ad, "Claude", "claude_desktop_config.json"), { absolute: true }),
    jsonTarget("cursor", "Cursor", join(h, ".cursor", "mcp.json")),
    jsonTarget("windsurf", "Windsurf", join(h, ".codeium", "windsurf", "mcp_config.json")),
    jsonTarget("vscode", "VS Code", join(ad, "Code", "User", "mcp.json"), { key: "servers", vscode: true, absolute: true }),
    jsonTarget("gemini", "Gemini CLI", join(h, ".gemini", "settings.json")),
    {
      id: "codex",
      label: "Codex",
      path: join(h, ".codex", "config.toml"),
      detected: existsSync(join(h, ".codex")),
      install(env) {
        const path = join(h, ".codex", "config.toml");
        const current = existsSync(path) ? readFileSync(path, "utf8") : "";
        if (existsSync(path)) copyFileSync(path, `${path}.bak`);
        const header = `[mcp_servers.${NAME}]`;
        // Drop any previous block of ours (up to the next table header) before appending a fresh one.
        const without = current.replace(new RegExp(`\\n?\\[mcp_servers\\.${NAME}(\\.env)?\\][\\s\\S]*?(?=\\n\\[(?!mcp_servers\\.${NAME}\\b)|$)`, "g"), "");
        const block = [header, `command = "npx"`, `args = ["-y", "${PACKAGE}"]`, ...(Object.keys(env).length ? ["", `[mcp_servers.${NAME}.env]`, ...Object.entries(env).map(([k, v]) => `${k} = ${JSON.stringify(v)}`)] : [])].join("\n");
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, `${without.trimEnd()}${without.trim() ? "\n\n" : ""}${block}\n`);
        return path;
      },
    },
  ];
  return list;
}

export function installInto(ids: string[] | "detected", env: Record<string, string> = {}) {
  const all = targets();
  const chosen = ids === "detected" ? all.filter((t) => t.detected) : all.filter((t) => ids.includes(t.id));
  return chosen.map((t) => {
    try {
      return { label: t.label, ok: true, where: t.install(env) };
    } catch (e) {
      return { label: t.label, ok: false, where: (e as Error).message };
    }
  });
}

export function manualConfig(): string {
  return JSON.stringify({ mcpServers: { [NAME]: serverEntry({}, false) } }, null, 2);
}
