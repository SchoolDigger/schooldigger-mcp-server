// OAuth round trip against a running server (default: `npx wrangler dev` on http://localhost:8787).
//
//   node tools/oauth-smoke.mjs [--url http://localhost:8787/mcp] [--expect-refused] [--no-wait]
//
// The key comes from SCHOOLDIGGER_APP_ID and SCHOOLDIGGER_APP_KEY and is sent only in the sign-in
// form POST, never printed or written. Steps, as an MCP client would take them:
//   1. POST /mcp with no credentials: 401 whose WWW-Authenticate points at the resource metadata;
//      fetch it, then the authorization server metadata it names.
//   2. Register a client (DCR).
//   3. /authorize with PKCE S256; post the key to the sign-in form with its CSRF token.
//   4. Exchange the code for tokens.
//   5. tools/list and one tools/call (1 API call).
//   6. Wait until the access token expires (start the server with `--var ACCESS_TOKEN_TTL:60`),
//      check it is refused, refresh, and call again (1 API call).
//   7. Refresh once more, then check the first refresh token is rejected (rotation).
//   8. Replay the code: refused, and the grant's tokens are revoked.
// With --expect-refused (Developer key): the form must refuse the key and issue no code (0 API calls).
// Exit code 0 when every check passes.

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : dflt;
};
const MCP_URL = opt("--url", "http://localhost:8787/mcp");
const EXPECT_REFUSED = args.includes("--expect-refused");
const NO_WAIT = args.includes("--no-wait");
const APP_ID = process.env.SCHOOLDIGGER_APP_ID;
const APP_KEY = process.env.SCHOOLDIGGER_APP_KEY;
if (!APP_ID || !APP_KEY) {
  console.error("Set SCHOOLDIGGER_APP_ID and SCHOOLDIGGER_APP_KEY.");
  process.exit(2);
}
const REDIRECT = "http://127.0.0.1:33418/callback";

const results = [];
function check(step, ok, note = "") {
  results.push({ step, pass: !!ok, note });
  return !!ok;
}
/** Never let a key into output. */
const scrub = (s) => String(s).split(APP_ID).join("<appID>").split(APP_KEY).join("<appKey>");

function finish() {
  for (const r of results) console.log(`${r.pass ? "PASS" : "FAIL"}  ${r.step}${r.note ? "  (" + scrub(r.note) + ")" : ""}`);
  const failed = results.filter((r) => !r.pass).length;
  console.log(failed ? `${failed} check(s) failed.` : "All checks passed.");
  process.exit(failed ? 1 : 0);
}

const b64url = (buf) => Buffer.from(buf).toString("base64url");

async function mcp(token, method, params = {}) {
  const r = await fetch(MCP_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await r.text();
  let msg;
  try {
    msg = JSON.parse(text.includes("data:") ? text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("") : text);
  } catch {}
  return { status: r.status, headers: r.headers, msg, text };
}

async function tokenRequest(tokenEndpoint, body) {
  const r = await fetch(tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

async function main() {
  // 1. Discovery from the 401. Clients open with initialize; a lone tools/list without
  //    credentials is answered on purpose (public tool list), so it can't be the probe.
  const first = await mcp(undefined, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "oauth-smoke", version: "1" } });
  const challenge = first.headers.get("www-authenticate") ?? "";
  const prmUrl = challenge.match(/resource_metadata="([^"]+)"/)?.[1];
  if (!check("1. 401 with resource_metadata", first.status === 401 && prmUrl, `HTTP ${first.status}`)) return finish();
  const prm = await (await fetch(prmUrl)).json();
  check("1. protected resource metadata", prm.resource === MCP_URL && prm.authorization_servers?.length, prm.resource);
  const asUrl = `${prm.authorization_servers[0]}/.well-known/oauth-authorization-server`;
  const as = await (await fetch(asUrl)).json();
  check(
    "1. authorization server metadata",
    as.issuer === prm.authorization_servers[0] && as.code_challenge_methods_supported?.includes("S256") && as.registration_endpoint,
    `CIMD ${as.client_id_metadata_document_supported ? "on" : "off"}`,
  );

  // 2. DCR.
  const reg = await fetch(as.registration_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "oauth-smoke",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  const client = await reg.json();
  if (!check("2. register (DCR)", reg.status === 201 && client.client_id, `HTTP ${reg.status}`)) return finish();

  // 3. Authorize with PKCE S256 and the sign-in form.
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const codeChallenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const state = b64url(crypto.getRandomValues(new Uint8Array(12)));
  const authUrl = new URL(as.authorization_endpoint);
  for (const [k, v] of Object.entries({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    state,
    resource: prm.resource,
  }))
    authUrl.searchParams.set(k, v);
  const page = await fetch(authUrl, { redirect: "manual" });
  const html = await page.text();
  const csrf = html.match(/name="csrf" value="([^"]+)"/)?.[1];
  const cookie = page.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  // On a zone with Cloudflare JavaScript Detections, Cloudflare appends its own inline <script>
  // (window.__CF$cv$params). Our CSP (default-src 'none') stops it running, so it is ignored here.
  const headersOk =
    page.headers.get("cache-control") === "no-store" &&
    page.headers.get("x-frame-options") === "DENY" &&
    /frame-ancestors 'none'/.test(page.headers.get("content-security-policy") ?? "");
  if (!check("3. sign-in page (CSRF token, binding cookie, headers, no script)", page.status === 200 && csrf && cookie && headersOk && !/<script/i.test(html.replace(/<script>window\.__CF\$cv\$params=[\s\S]*?<\/script>/g, "")), `HTTP ${page.status}`))
    return finish();
  const post = await fetch(as.authorization_endpoint, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie },
    body: new URLSearchParams({ csrf, app_id: APP_ID, app_key: APP_KEY }),
  });
  const location = post.headers.get("location");
  const postBody = await post.text();
  const echoed = postBody.includes(APP_ID) || postBody.includes(APP_KEY) || (location ?? "").includes(APP_ID) || (location ?? "").includes(APP_KEY);
  check("3. keys never echoed (page or redirect)", !echoed);

  if (EXPECT_REFUSED) {
    check("3. refused: no redirect, no code", post.status === 400 && !location, `HTTP ${post.status}`);
    check("3. refused: trial message", /7-day free trial/.test(postBody) && /developer\.schooldigger\.com\/plans/.test(postBody));
    return finish();
  }
  if (!check("3. sign-in redirects with a code", post.status === 302 && location, `HTTP ${post.status}`)) return finish();
  const cb = new URL(location);
  check("3. redirect carries state and iss", cb.searchParams.get("state") === state && cb.searchParams.get("iss") === as.issuer);
  const code = cb.searchParams.get("code");

  // 4. Code for tokens.
  const t1 = await tokenRequest(as.token_endpoint, {
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT,
    client_id: client.client_id,
    code_verifier: verifier,
    resource: prm.resource,
  });
  if (!check("4. token exchange", t1.status === 200 && t1.json.access_token && t1.json.refresh_token, `HTTP ${t1.status}, expires_in ${t1.json.expires_in}`))
    return finish();

  // 5. MCP with the token.
  const list = await mcp(t1.json.access_token, "tools/list");
  check("5. tools/list", list.status === 200 && list.msg?.result?.tools?.length === 8, `HTTP ${list.status}`);
  const call1 = await mcp(t1.json.access_token, "tools/call", { name: "search_schools", arguments: { st: "WA", city: "Shoreline", perPage: 3 } });
  const text1 = call1.msg?.result?.content?.[0]?.text ?? "";
  check("5. tools/call search_schools", call1.status === 200 && !call1.msg?.result?.isError && /schoolDiggerUrl/.test(text1), `HTTP ${call1.status}`);
  check("5. no plans link in OAuth mode", !/developer\.schooldigger\.com\/plans/.test(call1.text));

  // 6. Expiry, then refresh.
  const ttl = Number(t1.json.expires_in);
  if (NO_WAIT || ttl > 120) {
    check("6. access token expiry", NO_WAIT, `expires_in ${ttl}: start the server with --var ACCESS_TOKEN_TTL:60, or pass --no-wait`);
  } else {
    process.stdout.write(`Waiting ${ttl + 2} s for the access token to expire...\n`);
    await new Promise((r) => setTimeout(r, (ttl + 2) * 1000));
    const expired = await mcp(t1.json.access_token, "tools/list");
    check("6. expired access token refused", expired.status === 401, `HTTP ${expired.status}`);
  }
  const t2 = await tokenRequest(as.token_endpoint, { grant_type: "refresh_token", refresh_token: t1.json.refresh_token, client_id: client.client_id });
  if (!check("6. refresh", t2.status === 200 && t2.json.access_token && t2.json.refresh_token !== t1.json.refresh_token, `HTTP ${t2.status}`)) return finish();
  const call2 = await mcp(t2.json.access_token, "tools/call", { name: "search_schools", arguments: { st: "WA", city: "Shoreline", perPage: 3 } });
  check("6. tools/call after refresh", call2.status === 200 && !call2.msg?.result?.isError, `HTTP ${call2.status}`);

  // 7. Rotation: the first refresh token dies once its replacement has been used.
  const t3 = await tokenRequest(as.token_endpoint, { grant_type: "refresh_token", refresh_token: t2.json.refresh_token, client_id: client.client_id });
  check("7. second refresh", t3.status === 200, `HTTP ${t3.status}`);
  const old = await tokenRequest(as.token_endpoint, { grant_type: "refresh_token", refresh_token: t1.json.refresh_token, client_id: client.client_id });
  check("7. first refresh token rejected after rotation", old.status === 400 && old.json.error === "invalid_grant", `HTTP ${old.status} ${old.json.error ?? ""}`);

  // Last, because a replayed code revokes the whole grant (OAuth 2.1).
  const replay = await tokenRequest(as.token_endpoint, { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier });
  check("8. code is single-use", replay.status === 400 && replay.json.error === "invalid_grant", `HTTP ${replay.status}`);
  const after = await mcp(t3.json.access_token, "tools/list");
  check("8. replay revoked the grant's tokens", after.status === 401, `HTTP ${after.status}`);
  finish();
}

main().catch((e) => {
  check("unexpected error", false, e?.message ?? String(e));
  finish();
});
