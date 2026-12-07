# schooldigger-mcp-server

The SchoolDigger MCP server: a Cloudflare Worker (`sd-mcp`) that lets AI assistants call the
SchoolDigger API v3.1 with the user's own API key. Public repo (MIT). The spec and decisions live in
SchoolDigger's private coordination repo; this repo is a submodule of `githubSchooldigger`.

## Layout

- `src/core/`: no Cloudflare-specific code (a local stdio package could reuse it).
  - `api.ts` API client (plain fetch, one retry of 5xx/HTML pages); `errors.ts` error mapping (R5).
  - `tools.ts` the 8 tools (R2); `shape.ts` shaping and the 25 KB cap (R3).
  - `plans.ts` fixed plan table and notices (R4). A plan change on the API side means updating it.
  - `threescale.ts` 3scale `authorize` (service token or provider key) and the key decision
    (Developer/DEMO refused, R8 message).
  - `texts.ts` server instructions and `about_data` texts; `server.ts` builds one McpServer per request.
- `src/worker.ts`: entry point, default export only (workerd treats every named export as an entrypoint).
- `src/app.ts`: routing. `/mcp` with `X-API-Key` goes to direct-key mode before the OAuth provider;
  everything else goes to `@cloudflare/workers-oauth-provider` (one provider per origin: metadata,
  `/token`, `/register`, bearer validation), whose API handler re-checks the key and serves `/mcp`
  in OAuth mode.
- `src/auth.ts`: key checks shared by both modes and the sign-in page (authorize cache, failed-key limiter).
- `src/signin.ts`: the `/authorize` sign-in page (App ID + App Key, signed CSRF token, no script).
- `src/log.ts`: R9 log lines (fixed fields only).
- `test/`: vitest on recorded fixtures (`test/fixtures`, keys stripped); `test/worker.test.ts` runs the
  worker and the OAuth library in node with fakes (`test/worker-env.ts`). `tools/`: scripts.

## Build, test, run

```powershell
npm install
npx tsc --noEmit                 # type check
npm test                         # vitest
.\tools\New-DevVars.ps1 -VaultName <vault>     # writes the gitignored .dev.vars (az login)
npx wrangler dev --var ACCESS_TOKEN_TTL:60     # http://localhost:8787/mcp; short tokens for the refresh test
.\tools\smoke.ps1 -KeyScript <key script>      # direct-key mode, live
node tools\oauth-smoke.mjs                     # OAuth round trip; key from SCHOOLDIGGER_APP_ID / _KEY
node tools\oauth-smoke.mjs --expect-refused    # with a Developer key: refused, no code
```

- `smoke.ps1` spends 8 API calls per paid plan; `oauth-smoke.mjs` 2. The Developer checks spend none,
  and the Developer key allows only 20 calls a day: never use it for API calls.
- Re-record fixtures with `tools/record-fixtures.mjs` (see its header); never with a Developer key.
- Stop your own `wrangler dev` (by its PID) when done; never kill processes you didn't start.
- `wrangler dev`'s local trace store (`.wrangler/state`, gitignored) records subrequest URLs, keys
  included, whatever `observability` says. Clear it after live tests
  (`POST /cdn-cgi/local/explorer/api/local/observability/clear`).

## Rules

- **No deploy, `wrangler login`, `wrangler secret put`, KV namespace creation, npm publish, commit or
  push without the owner's OK.** The owner reviews diffs before any commit.
- **No secrets in files.** The 3scale credential and `COOKIE_SECRET` come from a key vault into the
  gitignored `.dev.vars`; deployed, from `wrangler secret put`. Test keys come from environment
  variables. Fixtures must never contain an appID or appKey. No vault names, internal paths or
  machine names in this repo.
- **Never log or store keys, prompts or tool arguments.** Logs are `src/log.ts` lines only; every
  fetch error is rethrown with a fixed message (URLs carry keys). OAuth `userId` is SHA-256(appID);
  the key itself is only in the library's encrypted `props`.
- Observability (`wrangler.jsonc`): traces and invocation logs stay off; any change is checked by
  deploying with sentinel secrets and searching Workers Logs for them.
- Each tool call makes at most one API call (plus one retry of a transient failure); `about_data` none.
- Tool results stay under 25 KB (`MAX_RESULT_BYTES`), cut oldest years first with a `truncated` note.
- Plan notices come from `plans.ts`, never from nulls in API records. OAuth-mode output has no plans
  links (ChatGPT rule); direct-key mode keeps them.
- The API behaviour this server relies on (error JSON, plan errors, field names) is tracked in
  SchoolDigger's private coordination repo. If the API behaves differently, stop and report.
- Pin exact dependency versions. Check current docs (MCP SDK, Cloudflare Agents, workers-oauth-provider,
  wrangler) before upgrading.
