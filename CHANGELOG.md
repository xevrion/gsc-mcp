# Changelog

## 0.1.3

Fixes from real-world feedback on hatchzip.dev:

- `audit_indexing` no longer skips pages that get a few impressions. It inspects the riskiest URLs first (never shown, then impressions that stopped in the last 28 days, then the least seen), shows each page's recent and 3-month impressions, calls out pages that dropped out of the index, and accepts `all: true`.
- Not-indexed pages come with the Search Console link where "Request indexing" lives, since the API cannot do it.
- Jump-link URLs (`/#download`) are folded out of page results instead of listed as separate pages, which also removes false cannibalization. `keepJumpLinks` brings them back in `search_analytics`. `http://`, `www.` and tracking-parameter duplicates are flagged in `site_overview`.
- `brand_split` finds misspellings of your brand in your own queries ("hachzip", "hatczip") and counts them as branded.
- URL inspection reads in plain English ("not crawled yet", "noindex meta tag") instead of raw values like `ROBOTS_TXT_STATE_UNSPECIFIED`.
- Date presets end on the newest day Search Console has finalized for the site, asked from Google instead of assuming a 3-day lag.
- New `query_report`: one query's position and clicks over time, the pages that rank for it, devices and countries.
- `page_report` takes `since` to compare the days after a date (a site update, say) with the days before.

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
