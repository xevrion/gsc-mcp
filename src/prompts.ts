import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const site = z.string().optional().describe("Site, e.g. example.com (optional if you have one property)");

function user(text: string) {
  return { messages: [{ role: "user" as const, content: { type: "text" as const, text } }] };
}

export function registerPrompts(server: McpServer) {
  server.registerPrompt(
    "seo_report",
    { title: "SEO report", description: "A plain-English report on how the site is doing and the 5 things to do next.", argsSchema: { site } },
    ({ site }) =>
      user(
        `Write an SEO report for ${site ?? "my site"} using Search Console. Call site_overview, then find_opportunities, find_low_ctr, find_content_decay and find_cannibalization. ` +
          `Lead with a three-sentence summary of how the site is doing. Then list the 5 highest-impact actions, each naming the exact page or query, what to change, and the estimated extra clicks from the tool output. ` +
          `Only use numbers that the tools returned. Keep it readable for someone who is not an SEO expert.`,
      ),
  );

  server.registerPrompt(
    "why_traffic_dropped",
    { title: "Why did my traffic drop?", description: "Find when and why clicks fell, and what to do about it.", argsSchema: { site } },
    ({ site }) =>
      user(
        `My Google traffic${site ? ` for ${site}` : ""} dropped. Use diagnose_traffic_drop first, then compare_periods by query for the worst pages, and inspect_url on the top 5 losing pages. ` +
          `Explain in plain English: when it happened, whether it lines up with a Google update, which pages and queries lost the most, and the likely cause for each. Finish with a prioritized fix list.`,
      ),
  );

  server.registerPrompt(
    "quick_wins",
    { title: "Quick wins", description: "Keywords close to page one, and exactly what to change on each page.", argsSchema: { site, brand: z.string().optional().describe("Brand name to exclude") } },
    ({ site, brand }) =>
      user(
        `Find SEO quick wins for ${site ?? "my site"}. Call find_opportunities${brand ? ` with brand "${brand}"` : ""} and find_low_ctr. ` +
          `Group the opportunities by page (use search_analytics filtered by query to find the ranking page when needed). For each page give: the target queries, a suggested new title tag under 60 characters, and 2-3 concrete content additions. Order by estimated extra clicks.`,
      ),
  );

  server.registerPrompt(
    "indexing_check",
    { title: "Indexing check", description: "Find pages Google is not showing and why.", argsSchema: { site } },
    ({ site }) =>
      user(
        `Check indexing for ${site ?? "my site"}. Call list_sitemaps, then audit_indexing. Group the problems by cause (not indexed, canonical mismatch, blocked by robots, never crawled) and explain how to fix each group in plain English.`,
      ),
  );

  server.registerPrompt(
    "content_refresh_plan",
    { title: "Content refresh plan", description: "Which old pages to update first and how.", argsSchema: { site } },
    ({ site }) =>
      user(
        `Make a content refresh plan for ${site ?? "my site"}. Call find_content_decay and find_cannibalization. For the top 10 decaying pages, pull their top queries with search_analytics (filter page equals the URL) and suggest what to update. Flag any page that should be merged into another instead.`,
      ),
  );
}
