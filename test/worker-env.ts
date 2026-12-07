/**
 * In-process harness for src/worker.ts under vitest (node): fake KV, Cache API, rate limiter and
 * a global fetch that answers 3scale and the API from fixtures. Keys here are made-up test values.
 */
import { vi } from "vitest";
import worker, { type Env } from "../src/worker.js";
import { fixture, fixtureFor, response, threescaleXml, type Plan } from "./helpers.js";

export const ORIGIN = "http://localhost:8787";
export const PROVIDER_KEY = "PROVIDERSECRET123";
export const COOKIE_SECRET = "test-cookie-secret-0123456789abcdef0123456789";

/** Made-up keys, distinctive so a leak is easy to spot in any output. */
export const KEYS = {
  pro: { appId: "appidPRO777", appKey: "appkeyPRO999" },
  basic: { appId: "appidBASIC777", appKey: "appkeyBASIC999" },
  developer: { appId: "appidDEV777", appKey: "appkeyDEV999" },
  bad: { appId: "appidBAD777", appKey: "appkeyBAD999" },
} as const;

/** Which 3scale fixture and API plan each app ID gets. Tests may change it (e.g. flip to developer). */
export const PLAN_OF: Record<string, { xml: string; status: number; plan?: Plan }> = {};

export function resetPlans(): void {
  for (const k of Object.keys(PLAN_OF)) delete PLAN_OF[k];
  PLAN_OF[KEYS.pro.appId] = { xml: "pro", status: 200, plan: "pro" };
  PLAN_OF[KEYS.basic.appId] = { xml: "basic", status: 200, plan: "basic" };
  PLAN_OF[KEYS.developer.appId] = { xml: "developer", status: 200 };
  PLAN_OF[KEYS.bad.appId] = { xml: "not-found", status: 404 };
}

export class FakeKV {
  data = new Map<string, { value: string; metadata?: unknown }>();
  async get(key: string, opts?: unknown) {
    const e = this.data.get(key);
    if (!e) return null;
    const type = typeof opts === "string" ? opts : (opts as { type?: string } | undefined)?.type;
    return type === "json" ? JSON.parse(e.value) : e.value;
  }
  async put(key: string, value: string, opts?: { metadata?: unknown }) {
    this.data.set(key, { value, metadata: opts?.metadata });
  }
  async delete(key: string) {
    this.data.delete(key);
  }
  async list(opts: { prefix?: string } = {}) {
    const keys = [...this.data.entries()]
      .filter(([k]) => k.startsWith(opts.prefix ?? ""))
      .map(([name, e]) => ({ name, metadata: e.metadata }));
    return { keys, list_complete: true, cursor: undefined };
  }
}

export class FakeCache {
  store = new Map<string, Response>();
  async match(req: Request) {
    return this.store.get(req.url)?.clone();
  }
  async put(req: Request, res: Response) {
    this.store.set(req.url, res.clone());
  }
  async delete(req: Request) {
    return this.store.delete(req.url);
  }
}

export interface Harness {
  env: Env;
  kv: FakeKV;
  cache: FakeCache;
  fetches: string[];
  limiterSuccess: { value: boolean };
  call: (input: string, init?: RequestInit) => Promise<Response>;
}

export function makeHarness(over: Partial<Env> = {}): Harness {
  resetPlans();
  const kv = new FakeKV();
  const cache = new FakeCache();
  const fetches: string[] = [];
  const limiterSuccess = { value: true };
  vi.stubGlobal("caches", { default: cache });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    fetches.push(url);
    const u = new URL(url);
    if (u.hostname.endsWith("3scale.net")) {
      const p = PLAN_OF[u.searchParams.get("app_id") ?? ""] ?? { xml: "not-found", status: 404 };
      return new Response(threescaleXml(p.xml), { status: p.status });
    }
    if (u.hostname === "api.schooldigger.com") {
      const p = PLAN_OF[u.searchParams.get("appID") ?? ""]?.plan ?? "pro";
      return response(fixture(p, fixtureFor(url)));
    }
    throw new Error("unexpected fetch");
  });
  const env: Env = {
    THREESCALE_PROVIDER_KEY: PROVIDER_KEY,
    THREESCALE_SERVICE_ID: "1",
    API_BASE: "https://api.schooldigger.com",
    COOKIE_SECRET,
    FAILED_AUTH_LIMITER: { limit: async () => ({ success: limiterSuccess.value }) } as unknown as RateLimit,
    OAUTH_KV: kv as unknown as KVNamespace,
    ...over,
  };
  const ctx = { waitUntil: (p: Promise<unknown>) => void p.catch(() => {}), passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
  const call = (input: string, init?: RequestInit) => {
    const url = input.startsWith("http") ? input : ORIGIN + input;
    const headers = new Headers(init?.headers);
    headers.set("Host", new URL(url).host); // node's Request adds no Host; the MCP SDK checks it
    return worker.fetch(new Request(url, { ...init, headers }), env, { ...ctx } as ExecutionContext);
  };
  return { env, kv, cache, fetches, limiterSuccess, call };
}

// ---------- OAuth client helpers ----------

const b64url = (b: Uint8Array) => Buffer.from(b).toString("base64url");

export async function pkce() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  return { verifier, challenge };
}

export const REDIRECT = "http://127.0.0.1:33418/callback";

export async function register(h: Harness): Promise<string> {
  const r = await h.call("/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Test <Client>",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  if (r.status !== 201) throw new Error(`register ${r.status} ${await r.text()}`);
  return ((await r.json()) as { client_id: string }).client_id;
}

export interface SigninPage {
  status: number;
  html: string;
  csrf: string;
  cookie: string;
}

export async function openSignin(h: Harness, clientId: string, challenge: string, state = "st4te"): Promise<SigninPage> {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    resource: `${ORIGIN}/mcp`,
  });
  const r = await h.call(`/authorize?${q}`);
  const html = await r.text();
  const csrf = html.match(/name="csrf" value="([^"]+)"/)?.[1] ?? "";
  const cookie = r.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  return { status: r.status, html, csrf, cookie };
}

export async function postSignin(h: Harness, page: SigninPage, appId: string, appKey: string, csrf = page.csrf, cookie = page.cookie) {
  return h.call("/authorize", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie, "CF-Connecting-IP": "203.0.113.9" },
    body: new URLSearchParams({ csrf, app_id: appId, app_key: appKey }).toString(),
    redirect: "manual",
  });
}

export async function token(h: Harness, body: Record<string, string>) {
  const r = await h.call("/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body).toString(),
  });
  return { status: r.status, json: (await r.json()) as Record<string, any> };
}

/** Full sign-in: register, authorize, post the key, exchange the code. */
export async function signIn(h: Harness, key: { appId: string; appKey: string }) {
  const clientId = await register(h);
  const { verifier, challenge } = await pkce();
  const page = await openSignin(h, clientId, challenge);
  const r = await postSignin(h, page, key.appId, key.appKey);
  const loc = r.headers.get("Location");
  if (r.status !== 302 || !loc) throw new Error(`sign-in ${r.status}`);
  const code = new URL(loc).searchParams.get("code")!;
  const t = await token(h, { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: `${ORIGIN}/mcp` });
  if (t.status !== 200) throw new Error(`token ${t.status} ${JSON.stringify(t.json)}`);
  return { clientId, access: t.json.access_token as string, refresh: t.json.refresh_token as string, location: loc };
}

/** One MCP JSON-RPC request to /mcp; returns HTTP status and the parsed JSON-RPC message (JSON or SSE). */
export async function mcp(h: Harness, headers: Record<string, string>, method: string, params: unknown = {}) {
  const r = await h.call("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await r.text();
  let msg: any;
  if (r.ok) {
    const data = text.includes("data:") ? text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("") : text;
    try {
      msg = JSON.parse(data);
    } catch {
      msg = undefined;
    }
  }
  return { status: r.status, headers: r.headers, text, msg };
}
