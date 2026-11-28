# Contributing

Thanks for wanting to help. Bug reports with a way to reproduce them are the most useful thing you can send.

## Setup

```bash
git clone https://github.com/xevrion/gsc-mcp
cd gsc-mcp
npm install
npm test           # unit + integration tests, no Google account needed
npm run build
npm run smoke      # starts the real server over stdio in demo mode and calls every tool
```

Everything runs against the built-in demo site (`GSC_DEMO=1`), so you can work on any tool without credentials. To try your change against real data, run `node dist/index.js auth` and then `node dist/index.js run <tool> --site yoursite.com`.

## Ground rules

- Read-only by default. Anything that changes a property belongs behind `GSC_ALLOW_WRITES` and in the `write` family.
- Tool output is for a model with a token budget. Compact markdown tables, short headers that state the site and date range, and a note when results were cut off.
- Never invent a number. If the API cannot answer something, say so in the output.
- Add a test for every bug fix, ideally one that failed before the fix.

## Pull requests

Keep them focused on one change, and describe what you verified. CI runs on Linux, macOS and Windows with Node 20, 22 and 24.
