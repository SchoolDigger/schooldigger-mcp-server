/**
 * Error mapping (R5). The API's error JSON contract is {"code","message","description","help"}
 * (SchoolDigger's API contract). Note: the API sends that JSON with
 * Content-Type text/plain, so JSON errors are told from HTML error pages by parsing the body,
 * never by the content type.
 */
import { MESSAGES } from "./threescale.js";

export interface ApiErrorBody {
  code: number;
  message: string;
  description: string;
  help?: string;
}

/** A failure the model should see as a tool error (isError: true), never a crash. */
export class ToolError extends Error {
  constructor(
    message: string,
    /** The key itself failed (API 401/403): the worker drops its cached approval. */
    readonly keyProblem = false,
  ) {
    super(message);
    this.name = "ToolError";
  }
}

export function parseApiError(text: string): ApiErrorBody | undefined {
  const t = text.trim();
  if (!t.startsWith("{")) return undefined;
  try {
    const j = JSON.parse(t) as Partial<ApiErrorBody>;
    if (j && typeof j === "object" && "code" in j && typeof j.description === "string") return j as ApiErrorBody;
  } catch {
    /* not JSON */
  }
  return undefined;
}

/** 5xx, or any non-JSON error page (Cloudflare or Azure HTML): retried once, then "temporarily unavailable". */
export function isTransient(status: number, text: string): boolean {
  if (status >= 500) return true;
  if (status >= 400 && !parseApiError(text)) return true;
  return false;
}

export const UNAVAILABLE = "SchoolDigger is temporarily unavailable. Please try again in a minute.";

function readHeaderInt(h: Headers, name: string): number | undefined {
  const v = h.get(name);
  if (v === null || v.trim() === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function resetText(seconds: number | undefined, now: Date): string {
  if (seconds === undefined) return "";
  const at = new Date(now.getTime() + seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  return ` It resets in ${seconds} seconds (${at}).`;
}

/**
 * 429: the minute limit (X-Rate-Limit-*) or a daily/monthly quota (X-{Period}Rate-Limit-*).
 * Whichever group shows 0 remaining is the one that ran out.
 */
export function rateLimitMessage(headers: Headers, body: ApiErrorBody | undefined, now = new Date()): string {
  const minuteRemaining = readHeaderInt(headers, "x-rate-limit-remaining");
  const minuteLimit = readHeaderInt(headers, "x-rate-limit-limit");
  const periods: { period: string; remaining: number; limit?: number; reset?: number }[] = [];
  for (const [name] of headers) {
    const m = name.toLowerCase().match(/^x-([a-z]+)rate-limit-remaining$/);
    if (!m || !m[1]) continue;
    const p = m[1];
    periods.push({
      period: p,
      remaining: readHeaderInt(headers, name) ?? 1,
      limit: readHeaderInt(headers, `x-${p}rate-limit-limit`),
      reset: readHeaderInt(headers, `x-${p}rate-limit-reset`),
    });
  }
  const quota = periods.find((p) => p.remaining <= 0);
  if (quota) {
    return (
      `The ${quota.period}ly API quota for this key is used up` +
      (quota.limit !== undefined ? ` (${quota.limit} calls per ${quota.period})` : "") +
      "." +
      resetText(quota.reset, now)
    ).replace("dayly", "daily");
  }
  if (minuteRemaining === undefined || minuteRemaining <= 0 || periods.length === 0) {
    return (
      `Rate limit reached: this key allows ${minuteLimit ?? "a limited number of"} calls a minute.` +
      resetText(readHeaderInt(headers, "x-rate-limit-reset"), now)
    );
  }
  return `Too many requests: ${body?.description ?? "the API refused the call."}`;
}

/** Maps a non-2xx API answer (already known not to be transient) to a tool error. */
export function mapApiError(status: number, headers: Headers, text: string, now = new Date()): ToolError {
  const body = parseApiError(text);
  if (status === 429) return new ToolError(rateLimitMessage(headers, body, now));
  const description = body?.description?.trim() || body?.message || `HTTP ${status}`;
  if (status === 401 || status === 403) {
    if (/referrer|ip address/i.test(description)) return new ToolError(MESSAGES.whitelisted, true);
    return new ToolError(`SchoolDigger refused the API key: ${description}`, true);
  }
  if (status === 404) return new ToolError(`Not found: ${description}`);
  // 400 and anything else: pass the API's description through (R5).
  return new ToolError(description);
}
