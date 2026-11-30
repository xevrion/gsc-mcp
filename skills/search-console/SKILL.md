---
name: search-console
description: Answer questions about a website's Google search traffic with the search-console MCP tools. Use when the user asks how their site is doing on Google, why traffic dropped, what to improve for SEO, which pages are not indexed, or anything about clicks, impressions, rankings, keywords or Core Web Vitals.
---

# Google Search Console

Pick the tool that answers the question in one call before reaching for raw data:

| The user asks | Start with |
| --- | --- |
| How is my site doing? | `site_overview` |
| Why did traffic drop? | `diagnose_traffic_drop`, then `page_report` on the worst pages |
| What should I work on? | `find_opportunities`, `find_low_ctr`, `find_content_decay` |
| Are my pages competing? | `find_cannibalization` |
| Did the Google update hit me? | `update_impact` |
| Which pages are not indexed? | `audit_indexing`, `inspect_url` |
| Is my site fast? | `page_speed` |
| How is one keyword doing? | `query_report` |
| Did my update help this page? | `page_report` with `since` |
| What do people search for? | `analyze_queries` |
| Anything else | `search_analytics` with dimensions and a filter |

Rules:

- If a tool says Search Console is not connected, call `connect_account` and give the user the link it returns.
- Only quote numbers the tools returned, and say which dates they cover. Finalized data lags about three days.
- Position is an impression-weighted average, so a page can rank first for one query and still average 8.
- When you recommend a change, name the exact page or query and the expected gain from the tool output.
- Pass `brand` to the opportunity tools when you know the brand name, so branded queries do not crowd out real opportunities.
- Prefer small limits. A few rows the user can act on beat a wall of data.
- Indexing cannot be requested through the API. Give the user the Search Console links the inspection tools return.
