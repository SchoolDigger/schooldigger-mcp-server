/**
 * sd-mcp: SchoolDigger MCP server on Cloudflare Workers (the handler; src/worker.ts is the entry point).
 *
 * /mcp is stateless Streamable HTTP (createMcpHandler) in two modes:
 * - direct key (R7): `X-API-Key: <appID>:<appKey>`. Routed here BEFORE the OAuth provider sees
 *   the request, so header clients never meet OAuth.
 * - OAuth (R6): `Authorization: Bearer <token>` issued by @cloudflare/workers-oauth-provider. The
 *   provider validates the token (audience included) and hands us the decrypted props
 *   { appId, appKey, plan }. No credentials at all gets the provider's 401 with the
 *   `resource_metadata` pointer.
 * Both modes re-check the key's plan on every request through the authorize cache (R6).
 *
 * The OAuth routes: /.well-known/oauth-protected-resource[/mcp], /.well-known/oauth-authorization-server,
 * /authorize (our sign-in page, src/signin.ts), /token, /register.
 *
 * Never log or store keys, prompts or tool arguments (R9: src/log.ts).
 */
import { OAuthError, OAuthProvider, type OAuthProviderOptions, type TokenExchangeCallbackOptions } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { checkKey, forgetKey, logKeyCheck, type Env } from "./auth.js";
import { ApiClient } from "./core/api.js";
import type { PlanTier, SessionMode } from "./core/plans.js";
import { createServer } from "./core/server.js";
import { MESSAGES } from "./core/threescale.js";
import { VERSION } from "./core/version.js";
import { appTag, logEvent } from "./log.js";
import { handleAuthorize } from "./signin.js";

export type { Env } from "./auth.js";

export const MCP_ROUTE = "/mcp";
export const AUTHORIZE_ROUTE = "/authorize";
export const TOKEN_ROUTE = "/token";
export const REGISTER_ROUTE = "/register";
const PRM_ROOT = "/.well-known/oauth-protected-resource";

/** What completeAuthorization stores (encrypted by the library) and the API handler receives. */
export interface OAuthProps {
  appId: string;
  appKey: string;
  /** Plan name at sign-in; the tier used for each request comes from the fresh re-check. */
  plan: string;
}

/** The SDK default CORS headers plus X-API-Key, so browser-based clients can send the key. */
const CORS = {
  headers: "Content-Type, Accept, Authorization, X-API-Key, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
};

const OAUTH_RECHECK_REFUSED =
  "The SchoolDigger API key behind this connection can no longer be used here (it was revoked or its plan changed). Sign in again.";

// ---------- shared MCP serving ----------

async function serveMcp(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  o: { appId: string; appKey: string; tier: PlanTier; mode: SessionMode },
): Promise<Response> {
  const api = new ApiClient({ baseUrl: env.API_BASE, appId: o.appId, appKey: o.appKey });
  const app = await appTag(o.appId);
  const handler = createMcpHandler(
    () =>
      createServer({
        api,
        tier: o.tier,
        mode: o.mode,
        // The API refused the key mid-session (revoked, suspended): forget the cached approval.
        onKeyProblem: () => ctx.waitUntil(forgetKey(o.appId, o.appKey)),
        observe: (e) =>
          logEvent({ event: "tool_call", tool: e.tool, plan: o.tier, app, mode: o.mode, status: e.ok ? "ok" : "error", ms: e.ms, bytes: e.bytes }),
      }),
    { route: MCP_ROUTE, corsOptions: CORS },
  );
  return handler(request, env, ctx);
}

// ---------- public tool list ----------

/** Largest body read when looking for an anonymous tools/list (a real one is about 60 bytes). */
const PUBLIC_PEEK_BYTES = 4096;

/**
 * A request with no credentials whose body is a single JSON-RPC `tools/list` gets the tool list
 * (directories such as mcptry ask for it without credentials). Everything else without credentials,
 * `initialize` included, still gets the provider's 401, so OAuth clients start sign-in as before.
 * The list is the same for every plan and no API or 3scale call is made.
 */
export async function isAnonymousToolsList(request: Request): Promise<boolean> {
  if (request.method !== "POST" || request.headers.has("Authorization") || request.headers.has("X-API-Key")) return false;
  const len = Number(request.headers.get("Content-Length") ?? "0");
  if (len > PUBLIC_PEEK_BYTES) return false;
  try {
    const text = await request.clone().text();
    if (text.length > PUBLIC_PEEK_BYTES) return false;
    const msg = JSON.parse(text) as unknown;
    return !!msg && typeof msg === "object" && !Array.isArray(msg) && (msg as { method?: unknown }).method === "tools/list";
  } catch {
    return false;
  }
}

function servePublicToolsList(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  logEvent({ event: "public_tools_list" });
  // No key: only the single tools/list request checked above reaches this server, so no tool runs.
  const api = new ApiClient({ baseUrl: env.API_BASE, appId: "", appKey: "" });
  const handler = createMcpHandler(() => createServer({ api, tier: "Basic", mode: "header" }), { route: MCP_ROUTE, corsOptions: CORS });
  return handler(request, env, ctx);
}

// ---------- direct-key mode (R7) ----------

/** 401/429/503 for direct-key clients. */
function unauthorized(message: string, status = 401): Response {
  return new Response(JSON.stringify({ error: status === 401 ? "invalid_token" : "error", error_description: message, message }), {
    status,
    headers: {
      "Content-Type": "application/json",
      "WWW-Authenticate": `X-API-Key realm="SchoolDigger MCP", error="invalid_token", error_description="${message.replace(/"/g, "'")}"`,
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Expose-Headers": "WWW-Authenticate",
    },
  });
}

export function parseApiKeyHeader(v: string | null): { appId: string; appKey: string } | "missing" | "malformed" {
  if (!v || !v.trim()) return "missing";
  const i = v.indexOf(":");
  if (i <= 0 || i === v.length - 1) return "malformed";
  return { appId: v.slice(0, i).trim(), appKey: v.slice(i + 1).trim() };
}

async function handleDirectKey(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const parsed = parseApiKeyHeader(request.headers.get("X-API-Key"));
  if (parsed === "missing") return unauthorized(MESSAGES.missing);
  if (parsed === "malformed") return unauthorized(MESSAGES.malformed);

  const check = await checkKey(env, request, parsed.appId, parsed.appKey, { limit: true });
  await logKeyCheck("header", check, parsed.appId);
  if (check.outcome === "rate_limited") return unauthorized(check.message, 429);
  if (check.outcome === "unavailable") return unauthorized(check.message, 503);
  if (check.outcome === "refused") return unauthorized(check.message);
  return serveMcp(request, env, ctx, { appId: parsed.appId, appKey: parsed.appKey, tier: check.tier, mode: "header" });
}

function mcpPreflight(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  // A CORS preflight carries no credentials: the handler answers it before building a server.
  return createMcpHandler(() => {
    throw new Error("no server for preflight");
  }, { route: MCP_ROUTE, corsOptions: CORS })(request, env, ctx);
}

// ---------- OAuth mode (R6) ----------

export function resourceMetadataUrl(origin: string): string {
  return `${origin}${PRM_ROOT}${MCP_ROUTE}`;
}

/** 401 for a token whose key no longer passes (Developer, DEMO, revoked): the client signs in again. */
function bearerRefused(origin: string, status = 401, message = OAUTH_RECHECK_REFUSED): Response {
  const code = status === 401 ? "invalid_token" : "temporarily_unavailable";
  return new Response(JSON.stringify({ error: code, error_description: message }), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "WWW-Authenticate": `Bearer realm="OAuth", error="${code}", error_description="${message.replace(/"/g, "'")}", resource_metadata="${resourceMetadataUrl(origin)}"`,
    },
  });
}

const oauthApiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const props = (ctx as ExecutionContext & { props?: OAuthProps }).props;
    const origin = new URL(request.url).origin;
    if (!props?.appId || !props.appKey) return bearerRefused(origin);
    const check = await checkKey(env, request, props.appId, props.appKey, { limit: false });
    await logKeyCheck("oauth_recheck", check, props.appId);
    if (check.outcome === "unavailable") return bearerRefused(origin, 503, MESSAGES.unavailable);
    if (check.outcome !== "approved") return bearerRefused(origin);
    return serveMcp(request, env, ctx, { appId: props.appId, appKey: props.appKey, tier: check.tier, mode: "oauth" });
  },
};

const defaultHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === AUTHORIZE_ROUTE) {
      if (!env.OAUTH_PROVIDER) throw new Error("OAuth helpers missing");
      return handleAuthorize(request, { env, oauth: env.OAUTH_PROVIDER });
    }
    if (url.pathname === "/" && request.method === "GET") {
      return Response.json({
        name: "SchoolDigger MCP server",
        version: VERSION,
        endpoint: `${url.origin}${MCP_ROUTE}`,
        auth: "OAuth sign-in with your App ID and App Key, or header X-API-Key: <appID>:<appKey> (paid SchoolDigger API plan)",
        docs: "https://github.com/SchoolDigger/schooldigger-mcp-server",
      });
    }
    return new Response("Not found", { status: 404 });
  },
};

/**
 * Refresh re-checks the key (R6): a key now on Developer/DEMO or revoked answers invalid_grant,
 * and the library then revokes the grant, so the client signs in again instead of looping.
 */
async function tokenExchangeCallback(o: TokenExchangeCallbackOptions<Env>) {
  if (o.grantType !== "refresh_token") return;
  const props = o.props as OAuthProps;
  const check = await checkKey(o.env, new Request("https://refresh.internal/"), props.appId, props.appKey, { limit: false });
  await logKeyCheck("oauth_refresh", check, props.appId);
  if (check.outcome === "unavailable") {
    throw new OAuthError("temporarily_unavailable", { description: MESSAGES.unavailable, statusCode: 503 });
  }
  if (check.outcome !== "approved") throw new OAuthError("invalid_grant", { description: OAUTH_RECHECK_REFUSED });
  if (check.planName !== props.plan) return { newProps: { ...props, plan: check.planName } };
  return;
}

/** Library errors: our own fixed-field line (code and stable reason slugs only, never `detail`). */
function onError(e: { code: string; status: number; internal: { category: string; reason: string } }): void {
  logEvent({ event: "oauth_error", code: e.code, category: e.internal.category, reason: e.internal.reason, status: e.status });
}

export function accessTokenTtl(env: Env): number | undefined {
  const n = Number(env.ACCESS_TOKEN_TTL);
  return Number.isInteger(n) && n >= 60 ? n : undefined;
}

/**
 * One provider per origin: the resource (token audience) and issuer are this origin's /mcp, so
 * the same code serves wrangler dev, workers.dev and mcp.schooldigger.com. A token issued on one
 * origin is not accepted on another.
 */
const providers = new Map<string, OAuthProvider<Env>>();

export function providerOptions(origin: string, env: Env): OAuthProviderOptions<Env> {
  return {
    apiRoute: MCP_ROUTE,
    apiHandler: oauthApiHandler,
    defaultHandler,
    authorizeEndpoint: AUTHORIZE_ROUTE,
    tokenEndpoint: TOKEN_ROUTE,
    clientRegistrationEndpoint: REGISTER_ROUTE,
    // Library defaults otherwise: access 1 hour, refresh 30 days rotated on use, DCR clients 90 days.
    ...(accessTokenTtl(env) ? { accessTokenTTL: accessTokenTtl(env) } : {}),
    clientIdMetadataDocumentEnabled: true, // also needs the global_fetch_strictly_public flag
    resourceMetadata: {
      resource: `${origin}${MCP_ROUTE}`,
      authorization_servers: [origin],
      resource_name: "SchoolDigger",
    },
    tokenExchangeCallback,
    onError,
  };
}

function providerFor(origin: string, env: Env): OAuthProvider<Env> {
  const key = `${origin}|${env.ACCESS_TOKEN_TTL ?? ""}`;
  let p = providers.get(key);
  if (!p) {
    p = new OAuthProvider<Env>(providerOptions(origin, env));
    providers.set(key, p);
  }
  return p;
}

/** The provider's bare 401 for a request with no credentials, with the direct-key hint as its body. */
async function withMissingKeyBody(res: Response): Promise<Response> {
  if (res.status !== 401 || res.headers.get("Content-Type")) return res;
  const headers = new Headers(res.headers);
  headers.set("Content-Type", "application/json");
  return new Response(JSON.stringify({ error: "invalid_token", error_description: MESSAGES.missing, message: MESSAGES.missing }), {
    status: 401,
    headers,
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      const url = new URL(request.url);
      // ChatGPT apps directory domain verification (plain-text token from OpenAI's dashboard).
      if (url.pathname === "/.well-known/openai-apps-challenge") {
        return env.OPENAI_APPS_CHALLENGE
          ? new Response(env.OPENAI_APPS_CHALLENGE, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } })
          : new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain" } });
      }
      if (url.pathname === MCP_ROUTE) {
        if (request.method === "OPTIONS") return await mcpPreflight(request, env, ctx);
        // Routing seam: a direct key never reaches the OAuth provider.
        if (request.headers.has("X-API-Key")) return await handleDirectKey(request, env, ctx);
        if (await isAnonymousToolsList(request)) return await servePublicToolsList(request, env, ctx);
      }
      // RFC 9728 puts /mcp's metadata at /.well-known/oauth-protected-resource/mcp (what the 401
      // points to); the bare path is answered with the same document for clients that try it first.
      if (url.pathname === PRM_ROOT) {
        url.pathname = PRM_ROOT + MCP_ROUTE;
        request = new Request(url, request);
      }
      const res = await providerFor(url.origin.toLowerCase(), env).fetch(request, env, ctx);
      if (url.pathname === MCP_ROUTE && !request.headers.has("Authorization")) return await withMissingKeyBody(res);
      return res;
    } catch {
      // Fixed text only: an error could carry a subrequest URL (and with it a key).
      logEvent({ event: "error", where: "fetch" });
      return new Response(JSON.stringify({ error: "server_error", error_description: "Internal error" }), {
        status: 500,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }
  },
} satisfies ExportedHandler<Env>;
