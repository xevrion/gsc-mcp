import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync, existsSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findClient, findDownloadedClient, readClientFile, readStore, resolveAuth, startLogin, logout, NotConfiguredError, LazyAuth } from "../src/auth.js";
import { installInto, targets } from "../src/install.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gsc-mcp-test-"));
  vi.stubEnv("GSC_MCP_CONFIG_DIR", join(dir, "config"));
  vi.stubEnv("GSC_MCP_HOME", dir);
  vi.stubEnv("HOME", dir);
  vi.stubEnv("USERPROFILE", dir);
  vi.stubEnv("GSC_NO_BROWSER", "1");
  for (const k of ["GSC_BUNDLED_CLIENT_ID", "GSC_BUNDLED_CLIENT_SECRET", "GSC_NO_SHARED_CLIENT", "GSC_SERVICE_ACCOUNT", "GOOGLE_APPLICATION_CREDENTIALS", "GSC_OAUTH_CLIENT_ID", "GSC_OAUTH_CLIENT_SECRET", "GSC_OAUTH_REFRESH_TOKEN", "GSC_PROFILE", "GSC_ALLOW_WRITES"]) vi.stubEnv(k, "");
});

afterEach(() => vi.unstubAllEnvs());

const clientJson = (id = "id.apps.googleusercontent.com") => JSON.stringify({ installed: { client_id: id, client_secret: "secret", redirect_uris: ["http://localhost"] } });

function saveProfile(name: string) {
  mkdirSync(join(dir, "config"), { recursive: true });
  const store = readStore();
  store.profiles[name] = { type: "oauth", client_id: "cid", client_secret: "cs", refresh_token: `rt-${name}`, scope: "https://www.googleapis.com/auth/webmasters.readonly", created: "2026-01-01" };
  writeFileSync(join(dir, "config", "credentials.json"), JSON.stringify(store));
}

describe("OAuth client discovery", () => {
  it("reads installed, web and flat client JSON", () => {
    const cases: [string, string][] = [
      [clientJson("a"), "a"],
      [JSON.stringify({ web: { client_id: "w", client_secret: "s" } }), "w"],
      [JSON.stringify({ client_id: "f", client_secret: "s" }), "f"],
    ];
    for (const [body, id] of cases) {
      const p = join(dir, `${id}.json`);
      writeFileSync(p, body);
      expect(readClientFile(p).client_id).toBe(id);
    }
  });

  it("rejects files that are not OAuth clients", () => {
    const p = join(dir, "sa.json");
    writeFileSync(p, JSON.stringify({ type: "service_account", client_email: "x" }));
    expect(() => readClientFile(p)).toThrow(/does not look like an OAuth client/);
  });

  it("picks the newest client_secret*.json from Downloads", () => {
    mkdirSync(join(dir, "Downloads"));
    const old = join(dir, "Downloads", "client_secret_old.apps.googleusercontent.com.json");
    const fresh = join(dir, "Downloads", "client_secret_new.apps.googleusercontent.com.json");
    writeFileSync(old, clientJson("old"));
    writeFileSync(fresh, clientJson("new"));
    utimesSync(old, new Date(2020, 1, 1), new Date(2020, 1, 1));
    writeFileSync(join(dir, "Downloads", "unrelated.json"), "{}");
    expect(findDownloadedClient()?.client_id).toBe("new");
    expect(findDownloadedClient(Date.now() + 60_000)).toBeNull();
  });

  it("falls back to the shared gsc-mcp app when the build has one, unless turned off", () => {
    expect(findClient()).toBeNull();
    vi.stubEnv("GSC_BUNDLED_CLIENT_ID", "shared.apps.googleusercontent.com");
    vi.stubEnv("GSC_BUNDLED_CLIENT_SECRET", "shared-secret");
    expect(findClient()?.source).toBe("gsc-mcp app");
    expect(findClient({ ownClient: true })).toBeNull();
    vi.stubEnv("GSC_NO_SHARED_CLIENT", "1");
    expect(findClient()).toBeNull();
  });

  it("prefers env over Downloads", () => {
    vi.stubEnv("GSC_OAUTH_CLIENT_ID", "env-id");
    vi.stubEnv("GSC_OAUTH_CLIENT_SECRET", "env-secret");
    expect(findClient()?.source).toBe("environment");
  });
});

describe("credential resolution", () => {
  it("explains how to connect when nothing is configured", async () => {
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", "");
    vi.stubEnv("CLOUDSDK_CONFIG", join(dir, "nogcloud"));
    await expect(resolveAuth()).rejects.toBeInstanceOf(NotConfiguredError);
    await expect(resolveAuth()).rejects.toThrow(/npx -y @xevrion\/gsc-mcp auth/);
  });

  it("uses a saved OAuth profile", async () => {
    saveProfile("default");
    const a = await resolveAuth();
    expect(a.method).toMatch(/OAuth profile "default"/);
    expect(a.canWrite).toBe(false);
  });

  it("recognizes a write-scoped profile exactly", async () => {
    saveProfile("default");
    const store = readStore();
    store.profiles.default.scope = "https://www.googleapis.com/auth/webmasters https://www.googleapis.com/auth/indexing";
    writeFileSync(join(dir, "config", "credentials.json"), JSON.stringify(store));
    expect((await resolveAuth()).canWrite).toBe(true);
  });

  it("prefers a service account over saved profiles", async () => {
    saveProfile("default");
    const { generateKeyPairSync } = await import("node:crypto");
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    vi.stubEnv("GSC_SERVICE_ACCOUNT", JSON.stringify({ type: "service_account", client_email: "bot@p.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) }));
    const a = await resolveAuth();
    expect(a.method).toBe("service account (bot@p.iam.gserviceaccount.com)");
  });

  it("stores credentials privately and can log out", () => {
    saveProfile("work");
    const path = join(dir, "config", "credentials.json");
    writeFileSync(path, readFileSync(path), { mode: 0o600 });
    expect(logout("work")).toBe(true);
    expect(logout("work")).toBe(false);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("offers every saved profile as an account unless one is pinned", async () => {
    saveProfile("default");
    saveProfile("agency");
    const lazy = new LazyAuth();
    expect((await lazy.accounts()).map((a) => a.name).sort()).toEqual(["agency", "default"]);
    vi.stubEnv("GSC_PROFILE", "agency");
    lazy.reset();
    expect(await lazy.accounts()).toHaveLength(1);
  });
});

describe("browser sign-in", () => {
  /** Follows the short local link to the Google URL it forwards to. */
  async function googleUrlFor(shortLink: string): Promise<URL> {
    const res = await fetch(shortLink, { redirect: "manual" });
    expect(res.status).toBe(302);
    return new URL(res.headers.get("location")!);
  }

  it("hands out a short local link that forwards to a PKCE loopback sign-in, and rejects a forged callback", async () => {
    const { authUrl, done } = await startLogin({ client: { client_id: "cid", client_secret: "cs", source: "test" }, openBrowser: false });
    // Nothing a shell or a chat message could mangle: no & or % in the link people get.
    expect(authUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    const u = await googleUrlFor(authUrl);
    expect(u.hostname).toBe("accounts.google.com");
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("access_type")).toBe("offline");
    expect(u.searchParams.get("scope")).toContain("webmasters.readonly");
    const redirect = new URL(u.searchParams.get("redirect_uri")!);
    expect(redirect.hostname).toBe("127.0.0.1");
    expect(redirect.port).toBe(new URL(authUrl).port);
    // Single-flight: a second caller joins the same sign-in instead of opening another server.
    expect((await startLogin({ client: { client_id: "cid", client_secret: "cs", source: "test" }, openBrowser: false })).authUrl).toBe(authUrl);
    const res = await fetch(`${redirect.origin}/callback?code=abc&state=wrong`);
    expect(res.status).toBe(400);
    await expect(done).rejects.toThrow(/state mismatch/);
  });

  it("asks for write and indexing scopes only with --write", async () => {
    const { authUrl, done } = await startLogin({ client: { client_id: "cid", client_secret: "cs", source: "test" }, openBrowser: false, write: true });
    const u = await googleUrlFor(authUrl);
    const scope = u.searchParams.get("scope")!;
    expect(scope).toContain("auth/webmasters ");
    expect(scope).toContain("auth/indexing");
    await fetch(`${new URL(u.searchParams.get("redirect_uri")!).origin}/callback?error=access_denied&state=x`);
    await expect(done).rejects.toThrow(/access_denied/);
  });
});

describe("installer", () => {
  it("adds itself to detected apps and keeps existing servers", () => {
    const cursor = join(dir, ".cursor", "mcp.json");
    mkdirSync(join(dir, ".cursor"));
    writeFileSync(cursor, JSON.stringify({ mcpServers: { other: { command: "x" } } }));
    mkdirSync(join(dir, ".gemini"));
    const results = installInto("detected");
    expect(results.map((r) => r.label).sort()).toEqual(["Cursor", "Gemini CLI"]);
    const cfg = JSON.parse(readFileSync(cursor, "utf8"));
    expect(cfg.mcpServers.other).toEqual({ command: "x" });
    expect(cfg.mcpServers["search-console"]).toEqual({ command: "npx", args: ["-y", "@xevrion/gsc-mcp"] });
    expect(existsSync(`${cursor}.bak`)).toBe(true);
  });

  it("uses an absolute npx for Claude Desktop and the VS Code server format", () => {
    installInto(["claude-desktop", "vscode"], { GSC_DEMO: "1" });
    const desktop = targets().find((t) => t.id === "claude-desktop")!.path!;
    const d = JSON.parse(readFileSync(desktop, "utf8")).mcpServers["search-console"];
    expect(d.command).toMatch(/npx(\.cmd)?$/);
    expect(d.env).toEqual({ GSC_DEMO: "1" });
    const vs = JSON.parse(readFileSync(targets().find((t) => t.id === "vscode")!.path!, "utf8"));
    expect(vs.servers["search-console"].type).toBe("stdio");
  });

  it("leaves a broken config untouched", () => {
    mkdirSync(join(dir, ".cursor"));
    const cursor = join(dir, ".cursor", "mcp.json");
    writeFileSync(cursor, "{ not json");
    const [r] = installInto(["cursor"]);
    expect(r.ok).toBe(false);
    expect(readFileSync(cursor, "utf8")).toBe("{ not json");
  });

  it("writes Codex TOML idempotently without touching other servers", () => {
    mkdirSync(join(dir, ".codex"));
    const path = join(dir, ".codex", "config.toml");
    writeFileSync(path, `model = "o4"\n\n[mcp_servers.other]\ncommand = "x"\n`);
    installInto(["codex"], { GSC_DEMO: "1" });
    installInto(["codex"], { GSC_DEMO: "1" });
    const toml = readFileSync(path, "utf8");
    expect(toml.match(/\[mcp_servers\.search-console\]/g)).toHaveLength(1);
    expect(toml.match(/\[mcp_servers\.search-console\.env\]/g)).toHaveLength(1);
    expect(toml).toContain(`[mcp_servers.other]\ncommand = "x"`);
    expect(toml).toContain('model = "o4"');
  });
});
