/**
 * 3scale Service Management API, authorize only (R6, R7). authorize checks a key and returns
 * its plan without counting a hit. Same call SchoolDiggerBatch makes (ThreeScale.cs).
 * No Cloudflare-specific code: plain fetch, and the XML is read with small regexes because
 * Workers have no DOMParser.
 */
import { isRefusedPlan, planTier, type PlanTier } from "./plans.js";
import { PLANS_URL, APPLICATIONS_URL } from "./version.js";

export interface UsageReport {
  period: string;
  max: number;
  current: number;
  periodEnd?: string;
}

export interface AuthorizeStatus {
  /** <status> answered (any HTTP status) vs. <error> answered. */
  kind: "status" | "error";
  authorized: boolean;
  reason?: string;
  plan?: string;
  /** <error code="..."> */
  errorCode?: string;
  hits: UsageReport[];
}

function decode(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .trim();
}

function tag(xml: string, name: string): string | undefined {
  const m = xml.match(new RegExp("<" + name + ">([\\s\\S]*?)</" + name + ">"));
  return m?.[1] !== undefined ? decode(m[1]) : undefined;
}

export function parseAuthorizeXml(xml: string): AuthorizeStatus {
  const err = xml.match(/<error(?:\s+code="([^"]*)")?\s*>([\s\S]*?)<\/error>/);
  if (err && !/<status>/.test(xml)) {
    return { kind: "error", authorized: false, errorCode: err[1], reason: decode(err[2] ?? ""), hits: [] };
  }
  if (!/<status>/.test(xml)) throw new Error("Unexpected 3scale response");
  const hits: UsageReport[] = [];
  for (const m of xml.matchAll(/<usage_report\s+metric="([^"]*)"\s+period="([^"]*)"\s*>([\s\S]*?)<\/usage_report>/g)) {
    if (m[1] !== "hits") continue;
    const body = m[3] ?? "";
    hits.push({
      period: (m[2] ?? "").toLowerCase(),
      max: Number(tag(body, "max_value") ?? 0),
      current: Number(tag(body, "current_value") ?? 0),
      periodEnd: tag(body, "period_end"),
    });
  }
  return {
    kind: "status",
    authorized: tag(xml, "authorized") === "true",
    reason: tag(xml, "reason"),
    plan: tag(xml, "plan"),
    hits,
  };
}

/** What the server does with a key. Messages are ours: 3scale reasons can echo the key, so they are never passed on. */
export type KeyDecision =
  | { outcome: "approved"; planName: string; tier: PlanTier; limited?: boolean }
  | { outcome: "refused"; reason: "developer" | "bad-key" | "whitelisted" | "not-authorized"; message: string };

export const MESSAGES = {
  developer: (planName: string) =>
    `SchoolDigger for AI assistants needs a paid API plan; ${planName} keys can't be used here. ` +
    `Every paid plan (Basic, Pro, Enterprise) starts with a 7-day free trial: ${PLANS_URL}`,
  badKey:
    "The SchoolDigger API key was not recognized. Send X-API-Key: <appID>:<appKey> with the App ID and App Key " +
    `from your application at ${APPLICATIONS_URL}`,
  whitelisted:
    "This key has referrer or IP restrictions, and calls from AI assistants come from Cloudflare with no referrer. " +
    `Create an application without referrer or IP restrictions for AI assistants: ${APPLICATIONS_URL}`,
  notAuthorized: "This SchoolDigger API key is not authorized to call the API (it may be suspended or its plan ended). " +
    `Check it at ${APPLICATIONS_URL}`,
  missing:
    "Missing SchoolDigger API key. Send the header X-API-Key: <appID>:<appKey> (App ID and App Key from " +
    `${APPLICATIONS_URL}). A paid plan is required: ${PLANS_URL}`,
  malformed: "X-API-Key must be <appID>:<appKey>, the App ID and App Key joined by a colon.",
  unavailable: "Could not check the SchoolDigger API key right now. Please try again in a minute.",
  tooManyFailures: "Too many failed key checks from this address. Wait a minute and try again.",
} as const;

/** Usage limits are a quota problem, not a bad key: let the call through so the tool reports it (R5). */
function isUsageLimit(reason: string | undefined): boolean {
  return !!reason && /usage limits? (are|is) exceeded/i.test(reason);
}

/** Referrer filters are how SchoolDigger keys are restricted to referrers or IPs (R8). */
function isReferrerProblem(s: AuthorizeStatus): boolean {
  return /referrer/i.test(s.errorCode ?? "") || /referrer/i.test(s.reason ?? "");
}

export function decide(s: AuthorizeStatus): KeyDecision {
  if (isReferrerProblem(s)) return { outcome: "refused", reason: "whitelisted", message: MESSAGES.whitelisted };
  if (s.kind === "error") return { outcome: "refused", reason: "bad-key", message: MESSAGES.badKey };
  // A wrong appKey comes back as <status> with the app's plan: answer "bad key" without revealing the plan.
  if (!s.authorized && /application key|not found/i.test(s.reason ?? "")) {
    return { outcome: "refused", reason: "bad-key", message: MESSAGES.badKey };
  }
  // Plan check before usage limits: a Developer key is refused even when it is also over its daily quota.
  if (s.plan && isRefusedPlan(s.plan)) {
    return { outcome: "refused", reason: "developer", message: MESSAGES.developer(s.plan) };
  }
  if (s.authorized) return { outcome: "approved", planName: s.plan ?? "", tier: planTier(s.plan) };
  if (isUsageLimit(s.reason)) return { outcome: "approved", planName: s.plan ?? "", tier: planTier(s.plan), limited: true };
  return { outcome: "refused", reason: "not-authorized", message: MESSAGES.notAuthorized };
}

/**
 * 3scale credential: a service token (preferred: scoped to one service) or the account-wide
 * provider key. The Service Management API takes either `service_token` + `service_id` or
 * `provider_key` (apisonator lib/3scale/backend/listener.rb, provider_key_from).
 */
export interface ThreeScaleConfig {
  serviceToken?: string;
  providerKey?: string;
  serviceId: string;
  baseUrl?: string;
  fetch?: typeof fetch;
}

export class ThreeScaleUnavailable extends Error {}

/**
 * Calls authorize. Throws ThreeScaleUnavailable (fixed messages, never the URL, which carries the
 * credential and the key) on a missing credential, a network error, a 5xx or an unreadable body.
 */
export async function authorize(cfg: ThreeScaleConfig, appId: string, appKey: string): Promise<AuthorizeStatus> {
  const base = (cfg.baseUrl ?? "https://su1.3scale.net").replace(/\/$/, "");
  const credential = cfg.serviceToken
    ? `service_token=${encodeURIComponent(cfg.serviceToken)}`
    : cfg.providerKey
      ? `provider_key=${encodeURIComponent(cfg.providerKey)}`
      : undefined;
  if (!credential) throw new ThreeScaleUnavailable("3scale credential not configured");
  const url =
    `${base}/transactions/authorize.xml?${credential}` +
    `&service_id=${encodeURIComponent(cfg.serviceId)}&app_id=${encodeURIComponent(appId)}&app_key=${encodeURIComponent(appKey)}`;
  let res: Response;
  let body: string;
  try {
    res = await (cfg.fetch ?? fetch)(url);
    body = await res.text();
  } catch {
    throw new ThreeScaleUnavailable("3scale unreachable");
  }
  // 409 (bad key, over limits) and 404 (unknown app) carry a valid XML body; only 5xx or no body is an outage.
  if (res.status >= 500 || !body.trim()) throw new ThreeScaleUnavailable(`3scale returned ${res.status}`);
  try {
    return parseAuthorizeXml(body);
  } catch {
    throw new ThreeScaleUnavailable("3scale answer unreadable");
  }
}
