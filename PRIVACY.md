# Privacy policy

gsc-mcp is software you run on your own computer. It has no servers, no accounts, and no analytics.

**What it accesses.** When you sign in, Google lets gsc-mcp read your Search Console data (and, only if you run `auth --write`, manage sitemaps, properties and indexing requests). The data goes directly from Google's APIs to your computer and to the AI app you connected it to. It is never sent to the gsc-mcp authors or anyone else.

**What it stores.** Your sign-in token is saved on your computer in `~/.config/gsc-mcp/credentials.json` (or `%APPDATA%\gsc-mcp` on Windows), readable only by your user. Search results are kept in memory for up to 10 minutes to avoid repeat requests, and never written to disk.

**What it sends elsewhere.** Nothing. The only network requests are to Google: the Search Console, Indexing and PageSpeed Insights APIs, and the public Search Status Dashboard.

**Removing access.** Run `npx -y @xevrion/gsc-mcp logout` to delete the saved token, and revoke the app at https://myaccount.google.com/permissions.

**Your AI app.** What your AI assistant does with the results it receives is covered by that app's own privacy policy.

Questions: open an issue at https://github.com/xevrion/gsc-mcp/issues.

Google API Services user data policy: gsc-mcp's use of information received from Google APIs adheres to the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including the Limited Use requirements.
