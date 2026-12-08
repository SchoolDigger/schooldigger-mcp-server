/**
 * R9 measurement: one JSON line per event, written with console.log (Workers Logs).
 *
 * Only the fields typed here are ever logged. Never log prompts, tool arguments, URLs, keys or
 * appIDs: an app is identified by the first 12 hex characters of SHA-256(appID), the same value
 * that starts its OAuth userId.
 */
import type { SessionMode } from "./core/plans.js";

export type AuthOutcome =
  | "success"
  | "developer_refused"
  | "bad_key"
  | "whitelisted"
  | "not_authorized"
  | "rate_limited"
  | "unavailable"
  | "csrf_failed";

/** Where a key check happened: the sign-in page, a direct-key request, or an OAuth token's re-check. */
export type AuthChannel = "signin" | "header" | "oauth_recheck" | "oauth_refresh";

export type LogEvent =
  | {
      event: "tool_call";
      tool: string;
      plan: string;
      app: string;
      mode: SessionMode;
      status: "ok" | "error";
      ms: number;
      bytes: number;
    }
  | { event: "auth"; channel: AuthChannel; outcome: AuthOutcome; plan?: string; app?: string }
  | { event: "oauth_error"; code: string; category: string; reason: string; status: number }
  | { event: "public_tools_list" }
  | { event: "error"; where: string };

export function logEvent(e: LogEvent): void {
  console.log(JSON.stringify(e));
}

export async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The appID as it appears in logs: first 12 hex characters of its SHA-256. */
export async function appTag(appId: string): Promise<string> {
  return (await sha256Hex(appId)).slice(0, 12);
}
