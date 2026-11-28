# Security

gsc-mcp runs on your machine and talks only to Google's APIs (Search Console, Indexing, PageSpeed Insights, and the public Search Status Dashboard). There is no telemetry and no server of ours in between.

- OAuth tokens are stored in `~/.config/gsc-mcp/credentials.json` (or `%APPDATA%\gsc-mcp` on Windows) with `0600` permissions.
- The default scope is `webmasters.readonly`. Write scopes are only requested when you run `auth --write`.
- `serve --http` refuses to listen on a public interface without `GSC_HTTP_TOKEN`.
- `GSC_ALLOWED_SITES` limits which properties the assistant can see at all.

Please report vulnerabilities privately through [GitHub security advisories](https://github.com/xevrion/gsc-mcp/security/advisories/new) rather than a public issue.
