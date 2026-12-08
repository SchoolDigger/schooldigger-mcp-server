/**
 * Key checks shared by direct-key mode (R7), the sign-in page and OAuth tokens (R6): 3scale
 * authorize behind the Workers Cache API (approvals 10 minutes, refusals 5), and the failed-key
 * limiter. Never logs or stores a key: the cache key is SHA-256(appID:appKey).
 */
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { MESSAGES, ThreeScaleUnavailable, authorize, decide, type KeyDecision } from "./core/threescale.js";
import { appTag, logEvent, sha256Hex, type AuthChannel, type AuthOutcome } from "./log.js";

export interface Env {
  /** Preferred 3scale credential (Service Management API `service_token`, scoped to the service). */
  THREESCALE_SERVICE_TOKEN?: string;
  /** Fallback 3scale credential (account-wide `provider_key`), used when no service token is set. */
  THREESCALE_PROVIDER_KEY?: string;
  THREESCALE_SERVICE_ID: string;
  API_BASE: string;
  /** Signs the sign-in page's CSRF token (32+ random bytes, a Worker secret). */
  COOKIE_SECRET?: string;
  /** Local testing only (`wrangler dev --var ACCESS_TOKEN_TTL:60`): access-token lifetime in seconds, at least 60. */
  ACCESS_TOKEN_TTL?: string;
  FAILED_AUTH_LIMITER?: RateLimit;
  OAUTH_KV: KVNamespace;
  /** ChatGPT apps domain check: the token from OpenAI's dashboard, served at /.well-known/openai-apps-challenge. */
  OPENAI_APPS_CHALLENGE?: string;
  /** Set by the OAuth provider before it calls our handlers. */
  OAUTH_PROVIDER?: OAuthHelpers;
}

export const APPROVED_TTL = 600; // R6: approvals cached 10 minutes
export const REFUSED_TTL = 300; // refusals 5 minutes
const CACHE_ORIGIN = "https://sd-mcp-auth.internal";

export type KeyCheck =
  | (KeyDecision & { fresh: boolean })
  | { outcome: "rate_limited"; message: string }
  | { outcome: "unavailable"; message: string };

/** Cache key: SHA-256 of appID and appKey (R6). The key itself is never stored. */
export async function cacheRequest(appId: string, appKey: string): Promise<Request> {
  return new Request(`${CACHE_ORIGIN}/authorize/${await sha256Hex(`${appId}:${appKey}`)}`);
}

async function readCache(req: Request): Promise<KeyDecision | undefined> {
  const hit = await caches.default.match(req);
  return hit ? ((await hit.json()) as KeyDecision) : undefined;
}

async function writeCache(req: Request, d: KeyDecision): Promise<void> {
  const ttl = d.outcome === "approved" ? APPROVED_TTL : REFUSED_TTL;
  await caches.default.put(
    req,
    new Response(JSON.stringify(d), { headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${ttl}` } }),
  );
}

/** Drops a cached decision (the API refused a key the cache had approved). */
export async function forgetKey(appId: string, appKey: string): Promise<void> {
  await caches.default.delete(await cacheRequest(appId, appKey));
}

export function clientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP") ?? "local";
}

async function blockRequest(ip: string): Promise<Request> {
  return new Request(`${CACHE_ORIGIN}/blocked/${await sha256Hex(ip)}`);
}

/**
 * Failed-key limiter (R6, R7): 10 refusals a minute per IP, counted with the rate limiting binding.
 * An IP over the limit is also marked in the cache for a minute so it stops reaching 3scale
 * (the mark does nothing where the Cache API is a no-op, e.g. on workers.dev). Approved keys are never counted.
 */
async function countFailure(env: Env, request: Request): Promise<boolean> {
  if (!env.FAILED_AUTH_LIMITER) return false;
  const ip = clientIp(request);
  const { success } = await env.FAILED_AUTH_LIMITER.limit({ key: ip });
  if (!success) {
    await caches.default.put(await blockRequest(ip), new Response("1", { headers: { "Cache-Control": "max-age=60" } }));
  }
  return !success;
}

export interface CheckOptions {
  /**
   * Count refusals against the client IP and honour its block. On for the sign-in page and direct
   * keys; off for OAuth re-checks, whose IP is the assistant platform's shared egress.
   */
  limit: boolean;
}

/** Checks a key: cached decision, else 3scale authorize. */
export async function checkKey(env: Env, request: Request, appId: string, appKey: string, opts: CheckOptions): Promise<KeyCheck> {
  const cacheReq = await cacheRequest(appId, appKey);
  const cached = await readCache(cacheReq);
  if (cached?.outcome === "approved") return { ...cached, fresh: false };
  if (opts.limit && (await caches.default.match(await blockRequest(clientIp(request))))) {
    return { outcome: "rate_limited", message: MESSAGES.tooManyFailures };
  }
  let decision: KeyDecision;
  let fresh = false;
  if (cached) decision = cached;
  else {
    try {
      decision = decide(
        await authorize(
          {
            serviceToken: env.THREESCALE_SERVICE_TOKEN || undefined,
            providerKey: env.THREESCALE_PROVIDER_KEY || undefined,
            serviceId: env.THREESCALE_SERVICE_ID,
          },
          appId,
          appKey,
        ),
      );
    } catch (e) {
      if (e instanceof ThreeScaleUnavailable) return { outcome: "unavailable", message: MESSAGES.unavailable };
      throw e;
    }
    fresh = true;
    await writeCache(cacheReq, decision);
  }
  if (decision.outcome === "refused" && opts.limit && (await countFailure(env, request))) {
    return { outcome: "rate_limited", message: MESSAGES.tooManyFailures };
  }
  return { ...decision, fresh };
}

export function outcomeOf(c: KeyCheck): AuthOutcome {
  if (c.outcome === "approved") return "success";
  if (c.outcome === "rate_limited" || c.outcome === "unavailable") return c.outcome;
  switch (c.reason) {
    case "developer":
      return "developer_refused";
    case "bad-key":
      return "bad_key";
    case "whitelisted":
      return "whitelisted";
    case "not-authorized":
      return "not_authorized";
  }
}

/**
 * Logs a key-check outcome (R9). `always` for the sign-in page (one line per attempt); otherwise
 * only checks that reached 3scale, plus limiter and outage outcomes, so a session's many requests
 * on one cached decision don't repeat the same line.
 */
export async function logKeyCheck(channel: AuthChannel, c: KeyCheck, appId: string, always = false): Promise<void> {
  const fresh = c.outcome === "approved" || c.outcome === "refused" ? c.fresh : true;
  if (!always && !fresh) return;
  logEvent({
    event: "auth",
    channel,
    outcome: outcomeOf(c),
    ...(c.outcome === "approved" ? { plan: c.tier } : {}),
    ...(c.outcome === "refused" && c.reason === "developer" ? { plan: "Developer/DEMO" } : {}),
    app: await appTag(appId),
  });
}
