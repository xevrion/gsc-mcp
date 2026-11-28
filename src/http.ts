import { createServer as createHttpServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer, VERSION } from "./server.js";
import { GscClient } from "./gsc.js";
import { LazyAuth } from "./auth.js";

/**
 * Streamable HTTP transport for running gsc-mcp as a shared service (a team
 * box, Docker, a remote agent). Stateless: each request gets a fresh MCP
 * server, while the Google client and its cache are shared.
 */
export async function serveHttp(opts: { port: number; host: string; token?: string }) {
  const local = opts.host === "127.0.0.1" || opts.host === "localhost" || opts.host === "::1";
  if (!local && !opts.token) throw new Error("Refusing to listen on a public interface without GSC_HTTP_TOKEN. Set a long random token, or use --host 127.0.0.1.");
  const shared = new GscClient(new LazyAuth());
  const expected = opts.token ? Buffer.from(`Bearer ${opts.token}`) : null;

  const http = createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, version: VERSION }));
      return;
    }
    if (url.pathname !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    if (expected) {
      const got = Buffer.from(req.headers.authorization ?? "");
      if (got.length !== expected.length || !timingSafeEqual(got, expected)) {
        res.writeHead(401, { "www-authenticate": "Bearer" }).end("Unauthorized");
        return;
      }
    }
    try {
      const server = createServer(process.env.GSC_DEMO ? undefined : shared);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        transport.close().catch(() => {});
        server.close().catch(() => {});
      });
      await server.connect(transport);
      let body: unknown;
      if (req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
      }
      await transport.handleRequest(req, res, body);
    } catch (e) {
      if (!res.headersSent) res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: (e as Error).message }, id: null }));
    }
  });
  await new Promise<void>((resolve) => http.listen(opts.port, opts.host, resolve));
  console.error(`gsc-mcp ${VERSION} listening on http://${opts.host}:${opts.port}/mcp${expected ? " (bearer token required)" : ""}`);
  return http;
}
