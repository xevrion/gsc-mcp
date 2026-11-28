// Writes gsc-mcp's shared Google OAuth client into the built dist/auth.js.
// Runs in the release workflow with values from GitHub Actions secrets, so the
// client never lives in git. Without them the build simply has no shared client.
import { readFileSync, writeFileSync } from "node:fs";

const id = process.env.GSC_SHARED_CLIENT_ID;
const secret = process.env.GSC_SHARED_CLIENT_SECRET;
const file = new URL("../dist/auth.js", import.meta.url);
const src = readFileSync(file, "utf8");

if (!id || !secret) {
  console.log("inject-client: no shared client configured, skipping");
  process.exit(0);
}
if (!src.includes("__GSC_SHARED_CLIENT_ID__") || !src.includes("__GSC_SHARED_CLIENT_SECRET__")) {
  console.error("inject-client: placeholders not found in dist/auth.js");
  process.exit(1);
}
writeFileSync(file, src.replace("__GSC_SHARED_CLIENT_ID__", id).replace("__GSC_SHARED_CLIENT_SECRET__", secret));
console.log("inject-client: shared client added to dist/auth.js");
