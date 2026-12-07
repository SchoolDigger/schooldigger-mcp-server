/**
 * The OAuth sign-in page, /authorize (R6). Our page, not the library's: the user enters the App ID
 * and App Key of a paid SchoolDigger API application.
 *
 * - GET validates the OAuth request (parseAuthRequest), starts a consent transaction (the library
 *   keeps the request server-side and binds its handle to this browser with a __Host- cookie) and
 *   renders the form with a CSRF token signed with COOKIE_SECRET. The token also carries a nonce
 *   set as our own __Host- cookie.
 * - POST checks the CSRF token and our cookie (before any 3scale call), then the key with 3scale. Only an approved paid key consumes the
 *   handle (approveConsent) and gets a code (completeAuthorization); a refused key re-renders the
 *   form with a message, so the user can try again without restarting from the app.
 * - Keys arrive by POST only and are never echoed: not in the page, a redirect or an error.
 * - No script at all; CSP forbids framing. Everything that came from the client is escaped.
 */
import { AuthorizationError, CimdFetchError, type ConsentDescription, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { checkKey, logKeyCheck, type Env, type KeyCheck } from "./auth.js";
import { MESSAGES } from "./core/threescale.js";
import { APPLICATIONS_URL, PLANS_URL } from "./core/version.js";
import { logEvent, sha256Hex } from "./log.js";

/** The library keeps a consent transaction for 10 minutes; the CSRF token lives as long. */
const CSRF_TTL_SECONDS = 600;
/** App ID and App Key inputs. */
const MAX_FIELD = 200;
/** The signed token is longer than any key field; never cut it (a cut signature never verifies). */
const MAX_TOKEN = 4096;
/** Client-supplied display strings are cut before signing, which keeps the token short. */
const MAX_DISPLAY = 120;
/** Our own browser-binding cookie, checked before any 3scale call. One per page (tabs don't collide). */
const BIND_COOKIE = "__Host-sd-signin-";

export const SIGNIN_HEADERS: Record<string, string> = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Frame-Options": "DENY",
  // No script-src: default-src 'none' blocks every script. No form-action: it could block the
  // redirect back to the client after the POST.
  "Content-Security-Policy": "frame-ancestors 'none'; default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

// ---------- CSRF token ----------

/** What the form carries between GET and POST, signed so it can't be altered or forged. */
export interface CsrfPayload {
  /** Consent transaction handle (also bound to the browser by the library's cookie). */
  h: string;
  /** Expiry, Unix seconds. */
  e: number;
  /** Nonce also set as this browser's binding cookie: a cross-site POST lacks it. */
  c: string;
  /** What the page shows, so a refused key can re-render it without consuming the handle. */
  n: string;
  d?: string;
  r: string;
  l: boolean;
}

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function fromB64url(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function signCsrf(secret: string, p: CsrfPayload): Promise<string> {
  const body = b64url(new TextEncoder().encode(JSON.stringify(p)));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret), new TextEncoder().encode(`csrf.${body}`)));
  return `${body}.${b64url(sig)}`;
}

/** Returns the payload when the signature is good and the token has not expired, else undefined. */
export async function verifyCsrf(secret: string, token: string, now = Date.now()): Promise<CsrfPayload | undefined> {
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return undefined;
  try {
    const ok = await crypto.subtle.verify(
      "HMAC",
      await hmacKey(secret),
      fromB64url(parts[1]),
      new TextEncoder().encode(`csrf.${parts[0]}`),
    );
    if (!ok) return undefined;
    const p = JSON.parse(new TextDecoder().decode(fromB64url(parts[0]))) as CsrfPayload;
    if (typeof p.h !== "string" || typeof p.c !== "string" || typeof p.e !== "number" || p.e * 1000 < now) return undefined;
    return p;
  } catch {
    return undefined;
  }
}

// ---------- page ----------

export const escapeHtml = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export interface Notice {
  text: string;
  link?: { href: string; label: string };
}

/** Sign-in messages (D1, R8). Our own wording: never 3scale's, which can echo the key. */
export function signinNotice(c: Exclude<KeyCheck, { outcome: "approved" }>): Notice {
  if (c.outcome === "rate_limited") return { text: "Too many failed sign-ins from this address. Wait a minute and try again." };
  if (c.outcome === "unavailable") return { text: MESSAGES.unavailable };
  switch (c.reason) {
    case "developer":
      return {
        text:
          "SchoolDigger for AI assistants needs a paid API plan; free Developer (and DEMO) keys can't be used here. " +
          "Every paid plan (Basic, Pro, Enterprise) starts with a 7-day free trial.",
        link: { href: PLANS_URL, label: "Start a 7-day trial" },
      };
    case "bad-key":
      return {
        text: "That App ID and App Key were not recognized. Copy both from your application.",
        link: { href: APPLICATIONS_URL, label: "Your applications" },
      };
    case "whitelisted":
      return {
        text:
          "This key has referrer or IP restrictions, and AI assistants call from Cloudflare with no referrer. " +
          "Create an application without referrer or IP restrictions for AI assistants.",
        link: { href: APPLICATIONS_URL, label: "Your applications" },
      };
    case "not-authorized":
      return {
        text: "This key is not authorized to call the API (it may be suspended or its plan ended).",
        link: { href: APPLICATIONS_URL, label: "Your applications" },
      };
  }
}

const STYLE = `
body{margin:0;background:#f8f9fa;color:#1a1a2e;font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:30rem;margin:3rem auto;padding:2rem;background:#fff;border:1px solid #e0e0e0;border-radius:.5rem}
.brand{font-weight:700;font-size:1.4rem;margin:0 0 .25rem}.brand span{color:#0d6efd}
h1{font-size:1.15rem;margin:1rem 0 .5rem}
p{margin:.5rem 0}.muted{color:#6c757d;font-size:.9rem}
.client{background:#dbeafe;border-radius:.375rem;padding:.75rem 1rem;margin:1rem 0}
.warn{background:#fff3cd;border:1px solid #ffe69c;border-radius:.375rem;padding:.75rem 1rem}
.error{background:#f8d7da;border:1px solid #f1aeb5;color:#58151c;border-radius:.375rem;padding:.75rem 1rem;margin:1rem 0}
label{display:block;font-weight:600;margin:1rem 0 .25rem}
input[type=text],input[type=password]{box-sizing:border-box;width:100%;padding:.5rem .75rem;border:1px solid #ced4da;border-radius:.375rem;font:inherit}
button{margin-top:1.25rem;width:100%;padding:.6rem;border:0;border-radius:.375rem;background:#0d6efd;color:#fff;font:inherit;font-weight:600;cursor:pointer}
a{color:#0d6efd}
`;

function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head>
<body><main><p class="brand">School<span>Digger</span></p>${body}</main></body></html>`;
}

export interface FormView {
  clientName: string;
  clientDomain?: string;
  redirectHost: string;
  redirectIsLoopback: boolean;
  csrf: string;
  action: string;
  notice?: Notice;
}

export function renderForm(v: FormView): string {
  const name = escapeHtml(v.clientName);
  const origin = v.clientDomain
    ? `Published by <strong>${escapeHtml(v.clientDomain)}</strong>.`
    : "This app registered itself; its name is not verified.";
  const notice = v.notice
    ? `<div class="error" role="alert">${escapeHtml(v.notice.text)}${
        v.notice.link ? ` <a href="${escapeHtml(v.notice.link.href)}" target="_blank" rel="noopener">${escapeHtml(v.notice.link.label)}</a>` : ""
      }</div>`
    : "";
  const loopback = v.redirectIsLoopback
    ? `<p class="warn"><strong>This sends access to an app on your computer.</strong> Continue only if you just started signing in from it.</p>`
    : "";
  return layout(
    "Sign in to SchoolDigger",
    `<h1>Connect ${name} to the SchoolDigger API</h1>
<div class="client"><p><strong>${name}</strong> is asking to look up school data with your SchoolDigger API key.</p>
<p class="muted">${origin} Access will be sent to <strong>${escapeHtml(v.redirectHost)}</strong>.</p></div>
${loopback}${notice}
<form method="post" action="${escapeHtml(v.action)}" autocomplete="off">
<input type="hidden" name="csrf" value="${escapeHtml(v.csrf)}">
<label for="app_id">App ID</label>
<input type="text" id="app_id" name="app_id" required maxlength="${MAX_FIELD}" spellcheck="false" autocapitalize="off">
<label for="app_key">App Key</label>
<input type="password" id="app_key" name="app_key" required maxlength="${MAX_FIELD}" autocomplete="off">
<p class="muted"><a href="${escapeHtml(APPLICATIONS_URL)}" target="_blank" rel="noopener">Where do I find these?</a>
Use an application without referrer or IP restrictions.</p>
<button type="submit">Sign in and allow</button>
</form>
<p class="muted">A paid API plan (Basic, Pro or Enterprise) is required; calls count against your plan.
<a href="${escapeHtml(PLANS_URL)}" target="_blank" rel="noopener">See plans</a> (each starts with a 7-day free trial).
Free Developer keys can't be used here.</p>
<p class="muted">Your key is stored encrypted for this connection only and is never logged.</p>`,
  );
}

export function renderError(message: string): string {
  return layout(
    "SchoolDigger sign-in",
    `<h1>Sign-in could not continue</h1><div class="error" role="alert">${escapeHtml(message)}</div>
<p class="muted">Close this window and connect again from your app.</p>`,
  );
}

function html(body: string, status: number, extra?: Headers): Response {
  const headers = new Headers(extra);
  for (const [k, v] of Object.entries(SIGNIN_HEADERS)) headers.set(k, v);
  return new Response(body, { status, headers });
}

// ---------- handler ----------

export interface SigninDeps {
  env: Env;
  oauth: OAuthHelpers;
  now?: () => number;
}

const clip = (v: string) => (v.length > MAX_DISPLAY ? v.slice(0, MAX_DISPLAY - 1) + "…" : v);

function readCookie(request: Request, name: string): string | undefined {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

function viewOf(p: CsrfPayload): Omit<FormView, "csrf" | "action"> {
  return { clientName: p.n, clientDomain: p.d, redirectHost: p.r, redirectIsLoopback: p.l };
}

export async function handleAuthorize(request: Request, deps: SigninDeps): Promise<Response> {
  const { env, oauth } = deps;
  const now = deps.now ?? Date.now;
  if (!env.COOKIE_SECRET) {
    logEvent({ event: "error", where: "signin_config" });
    return html(renderError("Sign-in is not configured on this server."), 500);
  }
  const action = new URL(request.url).pathname;
  try {
    if (request.method === "GET" || request.method === "HEAD") {
      const authReq = await oauth.parseAuthRequest(request);
      const d: ConsentDescription = await oauth.describeConsent(authReq);
      const consent = await oauth.beginConsent(authReq);
      const nonce = b64url(crypto.getRandomValues(new Uint8Array(18)));
      const p: CsrfPayload = {
        h: consent.handle,
        e: Math.floor(now() / 1000) + CSRF_TTL_SECONDS,
        c: nonce,
        n: clip(d.clientName),
        ...(d.clientDomain ? { d: clip(d.clientDomain) } : {}),
        r: clip(d.redirectHost),
        l: d.redirectIsLoopback,
      };
      const csrf = await signCsrf(env.COOKIE_SECRET, p);
      const headers = new Headers(consent.headers);
      headers.append(
        "Set-Cookie",
        `${BIND_COOKIE}${nonce.slice(0, 8)}=${nonce}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${CSRF_TTL_SECONDS}`,
      );
      return html(renderForm({ ...viewOf(p), csrf, action }), 200, headers);
    }
    if (request.method !== "POST") return html(renderError("Method not allowed."), 405);

    const form = await request.formData();
    const field = (k: string) => {
      const v = form.get(k);
      return typeof v === "string" ? v.trim().slice(0, MAX_FIELD) : "";
    };
    const token = form.get("csrf");
    const csrf = typeof token === "string" ? token.trim().slice(0, MAX_TOKEN) : "";
    const p = await verifyCsrf(env.COOKIE_SECRET, csrf, now());
    const bound = p ? readCookie(request, `${BIND_COOKIE}${p.c.slice(0, 8)}`) : undefined;
    if (!p || !bound || !timingSafeEqual(bound, p.c)) {
      logEvent({ event: "auth", channel: "signin", outcome: "csrf_failed" });
      return html(renderError("This sign-in page expired or was not opened from your app."), 400);
    }
    const reRender = (notice: Notice, status: number) => html(renderForm({ ...viewOf(p), csrf, action, notice }), status);

    const appId = field("app_id");
    const appKey = field("app_key");
    if (!appId || !appKey) return reRender({ text: "Enter both the App ID and the App Key." }, 400);

    const check = await checkKey(env, request, appId, appKey, { limit: true });
    await logKeyCheck("signin", check, appId, true);
    if (check.outcome !== "approved") {
      const status = check.outcome === "rate_limited" ? 429 : check.outcome === "unavailable" ? 503 : 400;
      return reRender(signinNotice(check), status);
    }

    const approved = await oauth.approveConsent(request, p.h);
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: await sha256Hex(appId), // no secret in userId (stored in the clear)
      metadata: {}, // nothing secret in metadata either
      scope: approved.request.scope,
      props: { appId, appKey, plan: check.planName }, // encrypted by the library
    });
    const headers = new Headers(approved.headers);
    headers.append("Set-Cookie", `${BIND_COOKIE}${p.c.slice(0, 8)}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`);
    for (const [k, v] of Object.entries(SIGNIN_HEADERS)) if (k !== "Content-Type") headers.set(k, v);
    headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers });
  } catch (e) {
    if (e instanceof AuthorizationError) {
      // Only parseAuthRequest attaches a validated redirect; anything else is rendered here.
      if (e.redirectTo) return Response.redirect(e.redirectTo, 302);
      return html(renderError(e.description), 400);
    }
    if (e instanceof CimdFetchError) return html(renderError("This app could not be verified (its client metadata could not be read)."), 400);
    throw e;
  }
}
