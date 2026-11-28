import type { OAuth2Client } from "google-auth-library";

// Loaded on first use: demo mode and the CLI help never pay for it.
const gal = () => import("google-auth-library");
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, existsSync, chmodSync, readdirSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import type { AddressInfo } from "node:net";
import type { Account, AccountSource, HeaderProvider } from "./gsc.js";

export const SCOPE_READ = "https://www.googleapis.com/auth/webmasters.readonly";
export const SCOPE_WRITE = "https://www.googleapis.com/auth/webmasters";
export const SCOPE_INDEXING = "https://www.googleapis.com/auth/indexing";

export interface OAuthProfile {
  type: "oauth";
  client_id: string;
  client_secret: string;
  refresh_token: string;
  scope: string;
  email?: string;
  created: string;
}

export interface Store {
  profiles: Record<string, OAuthProfile>;
}

export class NotConfiguredError extends Error {}

export function configDir(): string {
  if (process.env.GSC_MCP_CONFIG_DIR) return process.env.GSC_MCP_CONFIG_DIR;
  if (process.platform === "win32" && process.env.APPDATA) return join(process.env.APPDATA, "gsc-mcp");
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "gsc-mcp");
}

const storePath = () => join(configDir(), "credentials.json");

export function readStore(): Store {
  try {
    const data = JSON.parse(readFileSync(storePath(), "utf8"));
    return { profiles: data.profiles ?? {} };
  } catch {
    return { profiles: {} };
  }
}

function writeStore(store: Store) {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  writeFileSync(storePath(), JSON.stringify(store, null, 2), { mode: 0o600 });
  chmodSync(storePath(), 0o600);
}

export function profileName(): string {
  return process.env.GSC_PROFILE || "default";
}

export interface ResolvedAuth extends HeaderProvider {
  method: string;
  canWrite: boolean | "unknown";
}

function fromClient(client: { getRequestHeaders(): Promise<Headers> }, method: string, canWrite: ResolvedAuth["canWrite"]): ResolvedAuth {
  return { method, canWrite, headers: () => client.getRequestHeaders() };
}

/**
 * Credential lookup order:
 * 1. A service account, via GSC_SERVICE_ACCOUNT (path or inline JSON) or GOOGLE_APPLICATION_CREDENTIALS
 * 2. An OAuth profile saved by `gsc-mcp auth`
 * 3. GSC_OAUTH_CLIENT_ID / GSC_OAUTH_CLIENT_SECRET / GSC_OAUTH_REFRESH_TOKEN from the environment
 * 4. Application Default Credentials (gcloud)
 */
export async function resolveAuth(name = profileName()): Promise<ResolvedAuth> {
  const { GoogleAuth, OAuth2Client } = await gal();
  const wantWrite = writesEnabled();
  const scopes = wantWrite ? [SCOPE_WRITE, SCOPE_INDEXING] : [SCOPE_READ];

  const sa = process.env.GSC_SERVICE_ACCOUNT || process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (sa) {
    const trimmed = sa.trim();
    const auth = trimmed.startsWith("{")
      ? new GoogleAuth({ credentials: JSON.parse(trimmed), scopes })
      : new GoogleAuth({ keyFile: trimmed, scopes });
    const client = await auth.getClient();
    const email = (await auth.getCredentials()).client_email;
    return fromClient(client, `service account${email ? ` (${email})` : ""}`, true);
  }

  const profile = readStore().profiles[name];
  if (profile) {
    const client = new OAuth2Client(profile.client_id, profile.client_secret);
    client.setCredentials({ refresh_token: profile.refresh_token });
    return fromClient(client, `OAuth profile "${name}"${profile.email ? ` (${profile.email})` : ""}`, profile.scope.split(/\s+/).includes(SCOPE_WRITE));
  }

  const { GSC_OAUTH_CLIENT_ID: id, GSC_OAUTH_CLIENT_SECRET: secret, GSC_OAUTH_REFRESH_TOKEN: refresh } = process.env;
  if (id && secret && refresh) {
    const client = new OAuth2Client(id, secret);
    client.setCredentials({ refresh_token: refresh });
    return fromClient(client, "OAuth refresh token from environment", "unknown");
  }

  // Only try Application Default Credentials when they plausibly exist. Otherwise
  // the library probes the cloud metadata server and stalls for seconds first.
  const gcloudDir = process.env.CLOUDSDK_CONFIG || join(process.platform === "win32" ? process.env.APPDATA ?? "" : join(homedir(), ".config"), "gcloud");
  const adcFile = join(gcloudDir, "application_default_credentials.json");
  const onCloud = !!(process.env.K_SERVICE || process.env.GOOGLE_CLOUD_PROJECT || process.env.GCE_METADATA_HOST);
  if (existsSync(adcFile) || onCloud) try {
    const auth = new GoogleAuth({ scopes });
    const client = await auth.getClient();
    await client.getAccessToken();
    return fromClient(client, "Application Default Credentials", "unknown");
  } catch {}
  {
    throw new NotConfiguredError(
      [
        "Google Search Console is not connected yet.",
        "Run this once in a terminal, it opens your browser to sign in:",
        "",
        "    npx -y @xevrion/gsc-mcp auth",
        "",
        "Or set GSC_SERVICE_ACCOUNT to a service account key file. See https://github.com/xevrion/gsc-mcp#authentication",
      ].join("\n"),
    );
  }
}

export function writesEnabled(): boolean {
  return /^(1|true|yes)$/i.test(process.env.GSC_ALLOW_WRITES ?? "");
}

/**
 * Lazily resolves credentials on first use, so the server starts (and can explain
 * itself) without any. When several OAuth profiles are saved and no single one
 * is pinned with GSC_PROFILE, every profile is offered and each property is
 * served by whichever account can see it.
 */
export class LazyAuth implements HeaderProvider, AccountSource {
  private pending?: Promise<ResolvedAuth>;
  private multi?: { at: number; list: Account[] };

  async get(): Promise<ResolvedAuth> {
    this.pending ??= resolveAuth().catch((e) => {
      this.pending = undefined;
      throw e;
    });
    return this.pending;
  }

  async headers(): Promise<Headers> {
    return (await this.get()).headers();
  }

  async accounts(): Promise<Account[]> {
    const pinned = process.env.GSC_PROFILE || process.env.GSC_SERVICE_ACCOUNT || process.env.GOOGLE_APPLICATION_CREDENTIALS;
    const names = Object.keys(readStore().profiles);
    if (pinned || names.length < 2) return [{ name: (await this.get()).method, auth: this }];
    if (!this.multi || Date.now() - this.multi.at > 60_000) {
      const list = await Promise.all(names.map(async (n) => ({ name: n, auth: await resolveAuth(n) })));
      this.multi = { at: Date.now(), list };
    }
    return this.multi.list;
  }

  reset() {
    this.pending = undefined;
    this.multi = undefined;
  }
}

// ---------- interactive login ----------

export interface ClientConfig {
  client_id: string;
  client_secret: string;
  source: string;
}

// The project's own Google OAuth app, so people can just sign in instead of
// creating a Google Cloud project. The values are injected into the published
// build by the release workflow (scripts/inject-client.mjs) and are not kept in
// git. Google documents that installed-app client secrets cannot be kept
// confidential; what protects users is that only they can approve access on
// Google's consent screen, and data flows straight from Google to their machine.
// Builds without them, and GSC_NO_SHARED_CLIENT=1, fall back to your own client.
const SHARED_CLIENT_ID: string = "__GSC_SHARED_CLIENT_ID__";
const SHARED_CLIENT_SECRET: string = "__GSC_SHARED_CLIENT_SECRET__";

export function bundledClient(): ClientConfig | null {
  if (/^(1|true|yes)$/i.test(process.env.GSC_NO_SHARED_CLIENT ?? "")) return null;
  const client_id = process.env.GSC_BUNDLED_CLIENT_ID || SHARED_CLIENT_ID;
  const client_secret = process.env.GSC_BUNDLED_CLIENT_SECRET || SHARED_CLIENT_SECRET;
  if (client_id.startsWith("__") || client_secret.startsWith("__")) return null;
  return { client_id, client_secret, source: "gsc-mcp app" };
}

export function readClientFile(path: string): ClientConfig {
  const data = JSON.parse(readFileSync(path, "utf8"));
  const c = data.installed ?? data.web ?? data;
  if (!c.client_id || !c.client_secret) throw new Error(`${path} does not look like an OAuth client JSON (no client_id/client_secret)`);
  return { client_id: c.client_id, client_secret: c.client_secret, source: path };
}

/** Newest client_secret*.json in ~/Downloads, which is where Google's "Download JSON" button puts it. */
export function findDownloadedClient(since = 0): ClientConfig | null {
  const dir = join(homedir(), "Downloads");
  let best: { path: string; mtime: number } | null = null;
  try {
    for (const f of readdirSync(dir)) {
      if (!/^client_secret.*\.json$/i.test(f)) continue;
      const path = join(dir, f);
      const mtime = statSync(path).mtimeMs;
      if (mtime >= since && (!best || mtime > best.mtime)) best = { path, mtime };
    }
  } catch {
    return null;
  }
  if (!best) return null;
  try {
    return readClientFile(best.path);
  } catch {
    return null;
  }
}

const savedClientPath = () => join(configDir(), "client_secret.json");

export function findClient(opts: { clientFile?: string; profile?: string; ownClient?: boolean } = {}): ClientConfig | null {
  if (opts.clientFile) return readClientFile(opts.clientFile);
  if (process.env.GSC_OAUTH_CLIENT_ID && process.env.GSC_OAUTH_CLIENT_SECRET)
    return { client_id: process.env.GSC_OAUTH_CLIENT_ID, client_secret: process.env.GSC_OAUTH_CLIENT_SECRET, source: "environment" };
  const existing = readStore().profiles[opts.profile || profileName()];
  if (existing) return { client_id: existing.client_id, client_secret: existing.client_secret, source: "saved profile" };
  if (existsSync(savedClientPath())) {
    try {
      return readClientFile(savedClientPath());
    } catch {}
  }
  return findDownloadedClient() ?? (opts.ownClient ? null : bundledClient());
}

export function saveClient(c: ClientConfig) {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  writeFileSync(savedClientPath(), JSON.stringify({ installed: { client_id: c.client_id, client_secret: c.client_secret } }, null, 2), { mode: 0o600 });
}

export const SETUP_STEPS = [
  { title: "Create a Google Cloud project (any name, free, no billing needed)", url: "https://console.cloud.google.com/projectcreate" },
  { title: 'Turn on the "Google Search Console API"', url: "https://console.cloud.google.com/apis/library/searchconsole.googleapis.com" },
  { title: "Click Get started: app name, your email, Audience External, agree, Create", url: "https://console.cloud.google.com/auth/overview/create" },
  {
    title: "Branding: home page https://github.com/xevrion/gsc-mcp, privacy policy https://github.com/xevrion/gsc-mcp/blob/main/PRIVACY.md, authorised domain github.com, Save",
    url: "https://console.cloud.google.com/auth/branding",
  },
  { title: 'Audience: click "Publish app" (otherwise Google signs you out every 7 days)', url: "https://console.cloud.google.com/auth/audience" },
  { title: 'Clients: create a "Desktop app" client, then click "Download JSON"', url: "https://console.cloud.google.com/auth/clients/create" },
];

/** Walks a person through creating an OAuth client, then waits for the JSON to show up in Downloads. */
export async function guidedClientSetup(): Promise<ClientConfig> {
  const startedAt = Date.now() - 60_000;
  log("\nFirst, a one-time setup so Google lets this tool read your Search Console (about 2 minutes, free).\n");
  SETUP_STEPS.forEach((s, i) => log(`  ${i + 1}. ${s.title}\n     ${s.url}`));
  log("");
  if (process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    for (const [i, s] of SETUP_STEPS.entries()) {
      await rl.question(`Press Enter to open step ${i + 1}: ${s.title} `);
      openBrowser(s.url);
      if (i === SETUP_STEPS.length - 1) break;
    }
    rl.close();
  }
  log("\nWaiting for client_secret_....json to appear in your Downloads folder (or paste its path and press Enter)...");
  return new Promise((resolve, reject) => {
    let rl: ReturnType<typeof createInterface> | undefined;
    const finish = (c: ClientConfig) => {
      clearInterval(timer);
      rl?.close();
      saveClient(c);
      log(`Found OAuth client in ${c.source}`);
      resolve(c);
    };
    const timer = setInterval(() => {
      const c = findDownloadedClient(startedAt);
      if (c) finish(c);
    }, 1000);
    if (process.stdin.isTTY) {
      rl = createInterface({ input: process.stdin, output: process.stderr });
      rl.on("line", (line) => {
        const path = line.trim().replace(/^['"]|['"]$/g, "").replace(/^~/, homedir());
        if (!path) return;
        try {
          finish(readClientFile(path));
        } catch (e) {
          log((e as Error).message);
        }
      });
    }
    setTimeout(() => {
      clearInterval(timer);
      rl?.close();
      reject(new Error("Gave up waiting for the OAuth client JSON after 15 minutes"));
    }, 900_000).unref();
  });
}

export function openBrowser(url: string) {
  if (process.env.GSC_NO_BROWSER) return;
  // rundll32 hands the URL to the default browser without cmd.exe parsing it,
  // which would otherwise treat & and % in the URL as shell syntax.
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32" : "xdg-open";
  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  } catch {}
}

function log(s: string) {
  process.stderr.write(s + "\n");
}

export interface LoginResult {
  profile: string;
  email?: string;
  path: string;
  scope: string;
}

let activeLogin: { authUrl: string; done: Promise<LoginResult> } | undefined;

/**
 * Starts the browser sign-in and resolves once Google redirects back to the
 * local loopback server. Single-flight: concurrent callers share one flow.
 */
export async function startLogin(opts: { client: ClientConfig; write?: boolean; profile?: string; openBrowser?: boolean }): Promise<{ authUrl: string; done: Promise<LoginResult> }> {
  if (activeLogin) return activeLogin;
  const name = opts.profile || profileName();
  const client = opts.client;
  const scope = opts.write ? `${SCOPE_WRITE} ${SCOPE_INDEXING}` : SCOPE_READ;
  const state = randomUUID();

  let resolveUrl!: (u: string) => void;
  const urlReady = new Promise<string>((r) => (resolveUrl = r));

  const done = new Promise<LoginResult>((resolve, reject) => {
    let oauth: OAuth2Client;
    let verifier = "";
    let redirectUri = "";
    let googleUrl = "";
    const timeout = setTimeout(() => {
      server.close();
      reject(new Error("Timed out waiting for Google sign-in (10 minutes)"));
    }, 600_000);
    timeout.unref();
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", redirectUri);
      // The short link people (and AI assistants) are given. It forwards to
      // Google, so the long OAuth URL never passes through a shell or a chat
      // message where an & or % could get mangled.
      if (url.pathname === "/" && googleUrl) {
        res.writeHead(302, { location: googleUrl, "cache-control": "no-store" }).end();
        return;
      }
      if (url.pathname !== "/callback") {
        res.writeHead(404).end();
        return;
      }
      const err = url.searchParams.get("error");
      const code = url.searchParams.get("code");
      const page = (title: string, body: string, status = 200) => {
        res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
        res.end(
          `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>gsc-mcp</title><body style="font:16px/1.5 system-ui;display:grid;place-items:center;min-height:90vh;margin:0;background:#fafafa;color:#111"><div style="max-width:28rem;padding:2rem;text-align:center"><h2 style="margin:0 0 .5rem">${title}</h2><p style="color:#555">${body}</p></div>`,
        );
      };
      if (err || !code || url.searchParams.get("state") !== state) {
        page("Sign-in did not finish", escapeHtml(err ?? "The sign-in link was stale. Run the command again."), 400);
        clearTimeout(timeout);
        server.close();
        reject(new Error(`Sign-in failed: ${err ?? "state mismatch"}`));
        return;
      }
      try {
        const { tokens } = await oauth.getToken({ code, codeVerifier: verifier, redirect_uri: redirectUri });
        if (!tokens.refresh_token) throw new Error("Google did not return a refresh token. Remove the app at https://myaccount.google.com/permissions and try again.");
        let email: string | undefined;
        if (tokens.id_token) {
          try {
            email = JSON.parse(Buffer.from(tokens.id_token.split(".")[1], "base64url").toString()).email;
          } catch {}
        }
        const store = readStore();
        store.profiles[name] = { type: "oauth", client_id: client.client_id, client_secret: client.client_secret, refresh_token: tokens.refresh_token, scope, email, created: new Date().toISOString() };
        writeStore(store);
        page("Search Console connected", `Signed in${email ? ` as <b>${escapeHtml(email)}</b>` : ""}. You can close this tab and go back to your AI assistant.`);
        resolve({ profile: name, email, path: storePath(), scope });
      } catch (e) {
        page("Sign-in failed", escapeHtml((e as Error).message), 500);
        reject(e);
      } finally {
        clearTimeout(timeout);
        server.close();
      }
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", async () => {
      const { OAuth2Client } = await gal();
      redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;
      oauth = new OAuth2Client({ clientId: client.client_id, clientSecret: client.client_secret, redirectUri });
      const pkce = await oauth.generateCodeVerifierAsync();
      verifier = pkce.codeVerifier;
      const authUrl = oauth.generateAuthUrl({
        access_type: "offline",
        prompt: "consent",
        scope: [...scope.split(" "), "openid", "email"],
        state,
        code_challenge: pkce.codeChallenge,
        code_challenge_method: "S256" as never,
      });
      googleUrl = authUrl;
      resolveUrl(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    });
  }).finally(() => {
    activeLogin = undefined;
  });
  done.catch(() => {});

  const authUrl = await urlReady;
  if (opts.openBrowser !== false) openBrowser(authUrl);
  activeLogin = { authUrl, done };
  return activeLogin;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

export async function login(opts: { clientFile?: string; write?: boolean; profile?: string; noBrowser?: boolean; ownClient?: boolean }): Promise<LoginResult> {
  const client = findClient(opts) ?? (await guidedClientSetup());
  const { authUrl, done } = await startLogin({ client, write: opts.write, profile: opts.profile, openBrowser: !opts.noBrowser });
  log(opts.noBrowser ? `\nOpen this link to sign in with Google:\n\n${authUrl}\n` : `\nSign in with Google in the browser window that just opened. If nothing opened, visit:\n\n${authUrl}\n`);
  log(
    client.source === "gsc-mcp app"
      ? 'If Google says "Google hasn\'t verified this app", click Advanced, then "Go to gsc-mcp (unsafe)". Verification is in progress; gsc-mcp only asks to read Search Console and your data goes straight to this computer.\n'
      : 'If Google says "Google hasn\'t verified this app", click Advanced, then "Go to ... (unsafe)". It is your own app.\n',
  );
  return done;
}

export function logout(name = profileName()): boolean {
  const store = readStore();
  if (!store.profiles[name]) return false;
  delete store.profiles[name];
  writeStore(store);
  return true;
}

export function hasStoredFile(): boolean {
  return existsSync(storePath());
}
