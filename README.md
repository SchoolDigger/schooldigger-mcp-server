# SchoolDigger MCP Server

> **Draft (phase B, not live yet).** The hosted server at `https://mcp.schooldigger.com/mcp` is not
> deployed. Sections marked **TODO** are finished before launch (phase C: developer portal page,
> privacy notice, client snippets checked against each client's docs).

A [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server for the
[SchoolDigger K-12 School Data API](https://developer.schooldigger.com). It lets AI assistants
(Claude, ChatGPT, Cursor, VS Code, Claude Code) look up U.S. schools and districts during a
conversation: rankings, state test scores, enrollment and demographics, finance, graduation rates,
reviews and vaccination rates.

Calls are made with **your own SchoolDigger API key** and count against your plan, like any other
API call. A paid plan (Basic, Pro or Enterprise) is required; each starts with a 7-day free trial.
Free Developer keys can't be used with this server.
See [plans](https://developer.schooldigger.com/plans).

## What you can ask

- *"What are the top-rated elementary schools within 5 miles of 123 Main St, Shoreline WA?"*
- *"Compare math proficiency at the elementary schools in Lake Forest Park, WA."*
- *"Show the ranking trend for Lake Forest Park Elementary."*
- *"Which school district serves 17401 Ballinger Way NE, Lake Forest Park WA?"*

## Tools

| Tool | What it does | Plan notes |
|---|---|---|
| `search_schools` | Find schools by name, state, city, ZIP, district, level or location | Location search and charter/magnet/virtual filters: Pro, Enterprise |
| `get_school` | One school's profile plus the sections you ask for: test scores, rank history, demographics, finance, outcomes, reviews, vaccination | Test scores, finance, outcomes: Pro, Enterprise |
| `search_districts` | Find districts by name, state, city, ZIP or latitude/longitude | Latitude/longitude: Pro, Enterprise |
| `get_district` | One district's profile plus test scores, rank history, enrollment and staffing, finance, outcomes | Test scores, finance, outcomes: Pro, Enterprise |
| `school_rankings` | A state's school ranking list (elementary, middle or high) | |
| `district_rankings` | A state's district ranking list | |
| `district_for_address` | The district whose attendance boundary contains an address | Enterprise |
| `about_data` | How rankings work, what test-score fields and suppressed values mean, plan coverage (no API call) | |

Every tool is read-only. When your plan doesn't include something you asked for, the result says
so in `notices`. Results are kept under 25 KB; when trimming is needed the oldest years go first
and a `truncated` note says what was cut.

## Setup

You need your **App ID** and **App Key** from your
[applications page](https://developer.schooldigger.com/admin/applications/). Use an application
**without referrer or IP restrictions**: AI assistants call from Cloudflare's servers, with no referrer.

There are two ways to connect:

- **Sign in (OAuth).** Add `https://mcp.schooldigger.com/mcp` as a connector. Your assistant opens a
  SchoolDigger sign-in page; enter your App ID and App Key there. The key is checked against your
  plan, stored encrypted for that connection only, and never shown to the assistant. Used by
  claude.ai, ChatGPT and any client that supports MCP OAuth.
- **API key header.** Send the key as one header: `X-API-Key: <App ID>:<App Key>`. Used by Claude
  Code, Cursor and VS Code (below), or any client that lets you set request headers.

Either way the server re-checks your plan regularly: a key that is revoked or moved to a free
Developer plan stops working within 10 minutes.

### Claude Code

```sh
claude mcp add --transport http schooldigger https://mcp.schooldigger.com/mcp --header "X-API-Key: YOUR_APP_ID:YOUR_APP_KEY"
```

### Cursor

**TODO:** confirm the current `mcp.json` syntax against Cursor's docs before launch.

```json
{
  "mcpServers": {
    "schooldigger": {
      "url": "https://mcp.schooldigger.com/mcp",
      "headers": { "X-API-Key": "YOUR_APP_ID:YOUR_APP_KEY" }
    }
  }
}
```

### VS Code

**TODO:** verify against VS Code's MCP docs before launch.

```json
{
  "inputs": [
    { "type": "promptString", "id": "sd-key", "description": "SchoolDigger App ID:App Key", "password": true }
  ],
  "servers": {
    "schooldigger": {
      "type": "http",
      "url": "https://mcp.schooldigger.com/mcp",
      "headers": { "X-API-Key": "${input:sd-key}" }
    }
  }
}
```

### Claude (claude.ai) and ChatGPT

Add a custom connector with the URL `https://mcp.schooldigger.com/mcp` and sign in with your App ID
and App Key when asked (in ChatGPT, developer mode). The server supports OAuth 2.1 with PKCE, Client
ID Metadata Documents and dynamic client registration.

**TODO (phase D):** links to the Claude Connectors Directory and ChatGPT app listings.

## Data notes

- SchoolDigger ranks come from state test scores only (Average Standard Score). See
  [ranking methodology](https://www.schooldigger.com/aboutrankingmethodology.aspx).
- Some test values are ranges or were suppressed by the state to protect student privacy; they are
  returned as status objects, never as made-up exact numbers. See
  [data quality and suppression](https://developer.schooldigger.com/data-quality-and-suppression-schooldigger-api).
- Don't compare proficiency rates across states: each state has its own tests.

## Privacy

**TODO (phase C):** link the privacy notice. The server keeps no prompts and no tool arguments; your
key is used only to call the SchoolDigger API on your behalf and is never logged. For OAuth
connections the key is stored encrypted (it can be decrypted only with that connection's token)
until the sign-in expires (30 days after you sign in; the assistant then asks you to sign in again).
Usage logs record the tool name, plan, a short hash of the App ID, timing and result size.

## Development

```sh
npm install
npx tsc --noEmit
npm test
npx wrangler dev        # http://localhost:8787/mcp
```

`.dev.vars` (gitignored) needs `THREESCALE_SERVICE_TOKEN` (or `THREESCALE_PROVIDER_KEY`) and
`COOKIE_SECRET`. Live checks, with a key in `SCHOOLDIGGER_APP_ID` / `SCHOOLDIGGER_APP_KEY`:

```sh
npx wrangler dev --var ACCESS_TOKEN_TTL:60   # short access tokens for the refresh check
node tools/oauth-smoke.mjs                   # full OAuth round trip (paid key)
node tools/oauth-smoke.mjs --expect-refused  # Developer key: the sign-in form refuses it
```

Code layout: `src/core/` holds the API client, tools, shaping and plan table with no
Cloudflare-specific code; `src/app.ts` routes the Worker (direct-key mode, then
[`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider));
`src/signin.ts` is the sign-in page.

## About SchoolDigger

SchoolDigger provides data on **130,000+ U.S. public, charter and private schools** and
**18,500+ districts**. Since 2006. [schooldigger.com](https://www.schooldigger.com) ·
[API docs](https://developer.schooldigger.com/docs) · [llms.txt](https://developer.schooldigger.com/llms.txt)

## License

MIT. See [LICENSE](LICENSE).
