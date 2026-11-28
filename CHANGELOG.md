# Changelog

## 0.1.2

- Fix Google sign-in failing with `redirect_uri_mismatch` for some users. The browser and the AI assistant now get a short local link (`http://127.0.0.1:<port>/`) that forwards to Google, so the long sign-in URL can no longer be mangled by Windows `cmd` or by being retyped in a chat. On Windows the browser is opened with `rundll32` instead of `cmd start`.

## 0.1.1

- Sign in with Google directly: gsc-mcp now ships its own OAuth app, so setup no longer needs a Google Cloud project. Use `auth --own-client` or `GSC_NO_SHARED_CLIENT=1` to bring your own.
- Cannibalization leaves out branded queries by default (sitelinks are not competition); brand detection tolerates spacing ("break scale").
- Section reports keep subdomains apart on domain properties.
- Traffic drop diagnosis recognizes newly launched sites instead of reporting a drop.
- Fixed a slow credential probe when `CLOUDSDK_CONFIG` is set.

## 0.1.0

First release.

- 21 tools: site overview, raw search analytics (all dimensions incl. hour and brandedClassification, all search types incl. webMultimodal), period comparison, traffic drop diagnosis with Google update matching, content decay, striking-distance opportunities, low CTR, cannibalization with daily evidence, brand split, section rollups, page deep dive, query intent and topic clusters, anomaly detection, update impact, PageSpeed and Core Web Vitals, URL inspection, sitemap indexing audit, sitemaps.
- Write tools behind `GSC_ALLOW_WRITES`: submit/remove sitemaps, add/remove properties, Indexing API.
- `setup` wizard, `install` into Claude Code, Claude Desktop, Cursor, Windsurf, VS Code, Gemini CLI and Codex, and `demo` mode with a realistic synthetic site.
- OAuth (loopback + PKCE), service accounts, ADC, and several Google accounts at once.
- Streamable HTTP transport, Docker image, MCPB bundle, Claude Code plugin.
