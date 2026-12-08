/**
 * Worker-level tests (phase B): routing seam, sign-in page (CSRF, no key echo, Developer refusal),
 * OAuth round trip, plan re-check, and R9 log lines. Runs the real worker and the real
 * workers-oauth-provider in node with fakes from worker-env.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signCsrf, verifyCsrf } from "../src/signin.js";
import {
  COOKIE_SECRET,
  KEYS,
  ORIGIN,
  PLAN_OF,
  PROVIDER_KEY,
  REDIRECT,
  makeHarness,
  mcp,
  openSignin,
  pkce,
  postSignin,
  register,
  signIn,
  token,
  type Harness,
} from "./worker-env.js";

let h: Harness;
let logs: string[];

beforeEach(() => {
  h = makeHarness();
  logs = [];
  for (const level of ["log", "warn", "error", "info", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...a: unknown[]) => {
      logs.push(a.map((x) => (typeof x === "string" ? x : x instanceof Error ? `${x.message} ${x.stack}` : JSON.stringify(x))).join(" "));
    });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const header = (k: { appId: string; appKey: string }) => ({ "X-API-Key": `${k.appId}:${k.appKey}` });
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const threescaleCalls = () => h.fetches.filter((u) => u.includes("3scale.net")).length;

describe("ChatGPT domain verification", () => {
  it("serves the token as plain text when set, 404 when not", async () => {
    const set = makeHarness({ OPENAI_APPS_CHALLENGE: "tok-123" });
    const r = await set.call("/.well-known/openai-apps-challenge");
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("tok-123");
    const none = makeHarness();
    expect((await none.call("/.well-known/openai-apps-challenge")).status).toBe(404);
  });
});

describe("routing seam", () => {
  it("X-API-Key goes to direct-key mode before the OAuth provider", async () => {
    const r = await mcp(h, header(KEYS.pro), "tools/list");
    expect(r.status).toBe(200);
    expect(r.msg.result.tools).toHaveLength(8);
    expect(threescaleCalls()).toBe(1);
    expect(h.kv.data.size).toBe(0); // the provider stored nothing
  });

  it("X-API-Key wins even next to a bogus bearer token", async () => {
    const r = await mcp(h, { ...header(KEYS.pro), ...bearer("x:y:z") }, "tools/list");
    expect(r.status).toBe(200);
  });

  it("no credentials: the provider's 401 with the resource_metadata pointer, plus the direct-key hint", async () => {
    const r = await mcp(h, {}, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(r.status).toBe(401);
    expect(r.headers.get("WWW-Authenticate")).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
    expect(r.text).toMatch(/Missing SchoolDigger API key/);
    expect(threescaleCalls()).toBe(0);
  });

  it("no credentials: a lone tools/list gets the tool list, with no 3scale or API call", async () => {
    const withKey = await mcp(h, header(KEYS.pro), "tools/list");
    h.fetches.length = 0;
    const r = await mcp(h, {}, "tools/list");
    expect(r.status).toBe(200);
    expect(r.msg.result.tools).toHaveLength(8);
    expect(r.msg.result).toEqual(withKey.msg.result); // same list as a signed-in client sees
    expect(h.fetches).toHaveLength(0);
    expect(logs).toContain(JSON.stringify({ event: "public_tools_list" }));
  });

  it("every tool and every tool argument has a description (directories score these)", async () => {
    const r = await mcp(h, {}, "tools/list");
    const missing: string[] = [];
    for (const t of r.msg.result.tools) {
      if (!t.description) missing.push(t.name);
      for (const [k, v] of Object.entries(t.inputSchema.properties ?? {})) {
        if (!(v as { description?: string }).description) missing.push(`${t.name}.${k}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("no credentials: tool calls, other methods and batches are still refused with the OAuth 401", async () => {
    const calls = [
      await mcp(h, {}, "tools/call", { name: "about_data", arguments: {} }),
      await mcp(h, {}, "tools/call", { name: "search_schools", arguments: { q: "Lincoln" } }),
      await mcp(h, {}, "prompts/list"),
      await mcp(h, {}, "ping"),
    ];
    for (const r of calls) {
      expect(r.status).toBe(401);
      expect(r.headers.get("WWW-Authenticate")).toContain("resource_metadata=");
    }
    const batch = await h.call("/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify([
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "about_data", arguments: {} } },
      ]),
    });
    expect(batch.status).toBe(401);
    const big = await h.call("/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "x".repeat(5000) } }),
    });
    expect(big.status).toBe(401);
    expect(h.fetches).toHaveLength(0);
  });

  it("a bearer token on tools/list is still validated (no fallback to the public list)", async () => {
    const r = await mcp(h, bearer("u:g:nope"), "tools/list");
    expect(r.status).toBe(401);
  });

  it("a bad bearer token gets invalid_token from the provider", async () => {
    const r = await mcp(h, bearer("u:g:nope"), "tools/list");
    expect(r.status).toBe(401);
    expect(r.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
    expect(r.headers.get("WWW-Authenticate")).toContain("resource_metadata=");
  });

  it("direct-key mode still refuses Developer keys and bad keys (phase A behaviour)", async () => {
    expect((await mcp(h, header(KEYS.developer), "tools/list")).text).toMatch(/7-day free trial/);
    expect((await mcp(h, header(KEYS.bad), "tools/list")).text).toMatch(/not recognized/);
  });

  it("serves both metadata documents", async () => {
    const prm = await (await h.call("/.well-known/oauth-protected-resource/mcp")).json();
    expect(prm).toMatchObject({ resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN] });
    expect(await (await h.call("/.well-known/oauth-protected-resource")).json()).toEqual(prm);
    const as = (await (await h.call("/.well-known/oauth-authorization-server")).json()) as Record<string, unknown>;
    expect(as).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/authorize`,
      token_endpoint: `${ORIGIN}/token`,
      registration_endpoint: `${ORIGIN}/register`,
      code_challenge_methods_supported: ["S256"],
      authorization_response_iss_parameter_supported: true,
    });
  });
});

describe("sign-in page", () => {
  async function page() {
    const clientId = await register(h);
    const { verifier, challenge } = await pkce();
    return { clientId, verifier, page: await openSignin(h, clientId, challenge) };
  }

  it("shows the client name (escaped) and redirect host, links, and security headers; no script", async () => {
    const clientId = await register(h);
    const { challenge } = await pkce();
    const r = await h.call(
      `/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "s" })}`,
    );
    const html = await r.text();
    expect(r.status).toBe(200);
    expect(html).toContain("Test &#60;Client&#62;");
    expect(html).not.toContain("Test <Client>");
    expect(html).toContain("127.0.0.1");
    expect(html).toContain("https://developer.schooldigger.com/admin/applications");
    expect(html).toContain("https://developer.schooldigger.com/plans");
    expect(html).not.toMatch(/<script/i);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(r.headers.get("X-Frame-Options")).toBe("DENY");
    expect(r.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(r.headers.get("Content-Security-Policy")).not.toContain("script-src");
  });

  it("a paid key gets a code (with iss); the redirect carries no key", async () => {
    const { page: p } = await page();
    const r = await postSignin(h, p, KEYS.pro.appId, KEYS.pro.appKey);
    expect(r.status).toBe(302);
    const loc = r.headers.get("Location")!;
    const u = new URL(loc);
    expect(u.origin + u.pathname).toBe(REDIRECT);
    expect(u.searchParams.get("code")).toBeTruthy();
    expect(u.searchParams.get("iss")).toBe(ORIGIN);
    expect(loc).not.toContain(KEYS.pro.appId);
    expect(loc).not.toContain(KEYS.pro.appKey);
  });

  it("stores no key or appID in the clear: userId is SHA-256(appID), metadata empty", async () => {
    await signIn(h, KEYS.pro);
    const dump = JSON.stringify([...h.kv.data.entries()]);
    expect(dump).not.toContain(KEYS.pro.appId);
    expect(dump).not.toContain(KEYS.pro.appKey);
  });

  it("CSRF: a tampered, missing, foreign or expired token is refused before any key check", async () => {
    const { page: p } = await page();
    const [body, sig] = p.csrf.split(".");
    const tampered = `${body}.${sig!.slice(0, -2)}${sig!.endsWith("A") ? "B" : "A"}A`;
    for (const csrf of [tampered, "", "abc", await signCsrf("another-secret-another-secret-0000", { h: "x", e: 9e9, c: "nonce", n: "n", r: "r", l: false })]) {
      const r = await postSignin(h, p, KEYS.pro.appId, KEYS.pro.appKey, csrf);
      expect(r.status).toBe(400);
      expect(r.headers.get("Location")).toBeNull();
    }
    expect(threescaleCalls()).toBe(0);
    // expired
    const payload = (await verifyCsrf(COOKIE_SECRET, p.csrf))!;
    const old = await signCsrf(COOKIE_SECRET, { ...payload, e: Math.floor(Date.now() / 1000) - 1 });
    expect((await postSignin(h, p, KEYS.pro.appId, KEYS.pro.appKey, old)).status).toBe(400);
    expect(threescaleCalls()).toBe(0);
  });

  it("CSRF: a valid token from another browser (no binding cookie) is refused before any key check", async () => {
    const { page: p } = await page();
    // No cookies at all, and only the library's cookie (ours missing): both refused, 3scale never called.
    const libraryOnly = p.cookie.split("; ").filter((c) => !c.startsWith("__Host-sd-signin-")).join("; ");
    for (const cookie of ["", libraryOnly]) {
      const r = await postSignin(h, p, KEYS.pro.appId, KEYS.pro.appKey, p.csrf, cookie);
      expect(r.status).toBe(400);
      expect(r.headers.get("Location")).toBeNull();
    }
    expect(threescaleCalls()).toBe(0);
  });

  it("a long client name, domain or redirect host still signs in (display strings are cut before signing)", async () => {
    const r = await h.call("/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "A very long client name ".repeat(20), redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
    });
    const clientId = ((await r.json()) as { client_id: string }).client_id;
    const p = await openSignin(h, clientId, (await pkce()).challenge);
    expect(p.csrf.length).toBeGreaterThan(200);
    expect((await postSignin(h, p, KEYS.pro.appId, KEYS.pro.appKey)).status).toBe(302);
  });

  it("never echoes the keys: refused attempts re-render without them", async () => {
    const { page: p } = await page();
    for (const k of [KEYS.bad, KEYS.developer]) {
      const r = await postSignin(h, p, k.appId, k.appKey);
      const html = await r.text();
      expect(r.headers.get("Location")).toBeNull();
      expect(html).not.toContain(k.appId);
      expect(html).not.toContain(k.appKey);
      expect(html).toContain('name="app_id"');
    }
  });

  it("refuses a Developer key with the trial link, issues no code, and the page still works", async () => {
    const { page: p } = await page();
    const r = await postSignin(h, p, KEYS.developer.appId, KEYS.developer.appKey);
    const html = await r.text();
    expect(r.status).toBe(400);
    expect(html).toMatch(/free Developer \(and DEMO\) keys can&#39;t be used here/);
    expect(html).toMatch(/7-day free trial/);
    expect(html).toContain("https://developer.schooldigger.com/plans");
    expect(r.headers.get("Location")).toBeNull();
    // The consent handle was not consumed: a paid key on the same page still signs in.
    const ok = await postSignin(h, p, KEYS.pro.appId, KEYS.pro.appKey);
    expect(ok.status).toBe(302);
  });

  it("bad key and whitelisted messages", async () => {
    const { page: p } = await page();
    expect(await (await postSignin(h, p, KEYS.bad.appId, KEYS.bad.appKey)).text()).toMatch(/were not recognized/);
    PLAN_OF["appidREF"] = { xml: "synthetic-referrer", status: 409 };
    expect(await (await postSignin(h, p, "appidREF", "k")).text()).toMatch(/without referrer or IP restrictions/);
  });

  it("failed sign-ins count against the per-IP limiter", async () => {
    const { page: p } = await page();
    h.limiterSuccess.value = false;
    const r = await postSignin(h, p, KEYS.bad.appId, KEYS.bad.appKey);
    expect(r.status).toBe(429);
    expect(await r.text()).toMatch(/Too many failed sign-ins/);
    // Blocked for a minute: even a different key doesn't reach 3scale.
    const before = threescaleCalls();
    expect((await postSignin(h, p, KEYS.developer.appId, KEYS.developer.appKey)).status).toBe(429);
    expect(threescaleCalls()).toBe(before);
  });

  it("a code can't be exchanged without the PKCE verifier", async () => {
    const clientId = await register(h);
    const { challenge } = await pkce();
    const p = await openSignin(h, clientId, challenge);
    const loc = (await postSignin(h, p, KEYS.pro.appId, KEYS.pro.appKey)).headers.get("Location")!;
    const code = new URL(loc).searchParams.get("code")!;
    const t = await token(h, { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: "wrong".repeat(10) });
    expect(t.status).toBe(400);
    expect(t.json.error).toBe("invalid_grant");
  });
});

describe("OAuth mode", () => {
  it("round trip: token works on /mcp in oauth mode, refresh rotates", async () => {
    const s = await signIn(h, KEYS.pro);
    const list = await mcp(h, bearer(s.access), "tools/list");
    expect(list.status).toBe(200);
    expect(list.msg.result.tools).toHaveLength(8);
    const call = await mcp(h, bearer(s.access), "tools/call", { name: "search_schools", arguments: { st: "WA", city: "Shoreline" } });
    expect(call.msg.result.isError).toBeFalsy();

    const r1 = await token(h, { grant_type: "refresh_token", refresh_token: s.refresh, client_id: s.clientId });
    expect(r1.status).toBe(200);
    expect((await mcp(h, bearer(r1.json.access_token), "tools/list")).status).toBe(200);
    const r2 = await token(h, { grant_type: "refresh_token", refresh_token: r1.json.refresh_token, client_id: s.clientId });
    expect(r2.status).toBe(200);
    // The first refresh token stays valid only until its replacement is used.
    const old = await token(h, { grant_type: "refresh_token", refresh_token: s.refresh, client_id: s.clientId });
    expect(old.status).toBe(400);
    expect(old.json.error).toBe("invalid_grant");
  });

  it("no plan links in OAuth-mode results; direct-key mode keeps them", async () => {
    const s = await signIn(h, KEYS.basic);
    const args = { id: "530792001309", include: ["testScores", "finance", "outcomes", "rankHistory"], years: 10 };
    const o = await mcp(h, bearer(s.access), "tools/call", { name: "get_school", arguments: args });
    expect(o.text).toMatch(/not included in the Basic plan/);
    expect(o.text).not.toContain("developer.schooldigger.com/plans");
    const d = await mcp(h, header(KEYS.basic), "tools/call", { name: "get_school", arguments: args });
    expect(d.text).toContain("developer.schooldigger.com/plans");
  });

  it("re-check: a token whose key moved to Developer gets 401, and refresh is refused (grant revoked)", async () => {
    const s = await signIn(h, KEYS.pro);
    expect((await mcp(h, bearer(s.access), "tools/list")).status).toBe(200);
    // 3scale now says Developer; the 10-minute approval expires (simulated by clearing the cache).
    PLAN_OF[KEYS.pro.appId] = { xml: "developer", status: 200 };
    h.cache.store.clear();
    const r = await mcp(h, bearer(s.access), "tools/list");
    expect(r.status).toBe(401);
    expect(r.headers.get("WWW-Authenticate")).toMatch(/error="invalid_token".*resource_metadata="http:\/\/localhost:8787\/\.well-known\/oauth-protected-resource\/mcp"/);
    expect(r.text).not.toContain("developer.schooldigger.com/plans");
    const t = await token(h, { grant_type: "refresh_token", refresh_token: s.refresh, client_id: s.clientId });
    expect(t.status).toBe(400);
    expect(t.json.error).toBe("invalid_grant");
    // Even after 3scale approves again, the revoked grant stays dead: sign in again.
    PLAN_OF[KEYS.pro.appId] = { xml: "pro", status: 200, plan: "pro" };
    h.cache.store.clear();
    expect((await mcp(h, bearer(s.access), "tools/list")).status).toBe(401);
  });

  it("re-check uses the cache: a second request makes no 3scale call", async () => {
    const s = await signIn(h, KEYS.pro);
    await mcp(h, bearer(s.access), "tools/list");
    const n = threescaleCalls();
    await mcp(h, bearer(s.access), "tools/list");
    expect(threescaleCalls()).toBe(n);
  });
});

describe("R9 logs", () => {
  const ARG_VALUES = ["Shoreline", "530792001309", "17401 Ballinger"];

  it("one line per tool call and per auth outcome, with no key, appID, URL or argument", async () => {
    const s = await signIn(h, KEYS.pro);
    await mcp(h, bearer(s.access), "tools/call", { name: "search_schools", arguments: { st: "WA", city: "Shoreline" } });
    await mcp(h, bearer(s.access), "tools/call", { name: "get_school", arguments: { id: "530792001309" } });
    await mcp(h, header(KEYS.basic), "tools/call", {
      name: "district_for_address",
      arguments: { address: "17401 Ballinger Way NE Lake Forest Park WA 98155" },
    });
    await mcp(h, header(KEYS.developer), "tools/list");
    await mcp(h, header(KEYS.bad), "tools/list");
    const clientId = await register(h);
    const p = await openSignin(h, clientId, (await pkce()).challenge);
    await postSignin(h, p, KEYS.developer.appId, KEYS.developer.appKey);
    await postSignin(h, p, "tampered", "k", "bad.token");
    // A 3scale outage whose fetch error would carry the URL.
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      throw new Error(`connect failed ${String(input)}`);
    });
    await mcp(h, header({ appId: "appidOUTAGE", appKey: "appkeyOUTAGE" }), "tools/list");

    const lines = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    const tools = lines.filter((l) => l.event === "tool_call");
    expect(tools).toHaveLength(3);
    for (const t of tools) expect(Object.keys(t).sort()).toEqual(["app", "bytes", "event", "mode", "ms", "plan", "status", "tool"]);
    expect(tools.map((t) => t.mode)).toEqual(["oauth", "oauth", "header"]);
    expect(tools[2]).toMatchObject({ tool: "district_for_address", status: "error", plan: "Basic" });
    expect(tools[0]!.app).toMatch(/^[0-9a-f]{12}$/);

    const auth = lines.filter((l) => l.event === "auth").map((l) => `${l.channel}:${l.outcome}`);
    expect(auth).toEqual(
      expect.arrayContaining([
        "signin:success",
        "header:success",
        "header:developer_refused",
        "header:bad_key",
        "signin:developer_refused",
        "signin:csrf_failed",
        "header:unavailable",
      ]),
    );

    const all = logs.join("\n");
    for (const k of Object.values(KEYS)) {
      expect(all).not.toContain(k.appId);
      expect(all).not.toContain(k.appKey);
    }
    for (const s of [PROVIDER_KEY, COOKIE_SECRET, "appidOUTAGE", "appkeyOUTAGE", "http", "3scale.net", ...ARG_VALUES]) expect(all).not.toContain(s);
  });
});
