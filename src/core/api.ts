/**
 * SchoolDigger API v3.1 client (R0, R1). Plain fetch, no Cloudflare-specific code.
 * One tool call = at most one API call (plus one retry of a transient failure, R5).
 * The appID/appKey travel as query parameters, the API's documented form; URLs are never logged.
 */
import { USER_AGENT } from "./version.js";
import { ToolError, UNAVAILABLE, isTransient, mapApiError } from "./errors.js";

export interface ApiCredentials {
  appId: string;
  appKey: string;
}

export interface ApiClientOptions extends ApiCredentials {
  /** e.g. https://api.schooldigger.com */
  baseUrl: string;
  fetch?: typeof fetch;
  /** Delay before the one retry (R5: 1 s). Tests set 0. */
  retryDelayMs?: number;
}

export type Query = Record<string, string | number | boolean | undefined | null>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class ApiClient {
  readonly #o: Required<Omit<ApiClientOptions, "fetch">> & { fetch: typeof fetch };
  /** Number of HTTP requests made (tests assert the one-call rule). */
  calls = 0;

  constructor(o: ApiClientOptions) {
    this.#o = {
      ...o,
      baseUrl: o.baseUrl.replace(/\/$/, ""),
      fetch: o.fetch ?? ((input, init) => fetch(input, init)),
      retryDelayMs: o.retryDelayMs ?? 1000,
    };
  }

  url(path: string, query: Query = {}): string {
    const u = new URL(this.#o.baseUrl + "/v3.1" + path);
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === "") continue;
      u.searchParams.set(k, String(v));
    }
    u.searchParams.set("appID", this.#o.appId);
    u.searchParams.set("appKey", this.#o.appKey);
    return u.toString();
  }

  /** GET a v3.1 path. Returns the parsed JSON, or throws ToolError. */
  async get<T = unknown>(path: string, query: Query = {}): Promise<T> {
    const url = this.url(path, query);
    for (let attempt = 0; ; attempt++) {
      let status = 0;
      let text = "";
      let headers = new Headers();
      try {
        this.calls++;
        const res = await this.#o.fetch(url, { headers: { "User-Agent": USER_AGENT, Accept: "application/json" } });
        status = res.status;
        headers = res.headers;
        text = await res.text();
      } catch {
        status = 0; // network failure: treated as transient
      }
      if (status >= 200 && status < 300) {
        try {
          return JSON.parse(text) as T;
        } catch {
          // A 200 with an HTML body is an edge error page: transient.
          status = 502;
        }
      }
      if (status === 0 || isTransient(status, text)) {
        if (attempt === 0) {
          await sleep(this.#o.retryDelayMs);
          continue;
        }
        throw new ToolError(UNAVAILABLE);
      }
      throw mapApiError(status, headers, text);
    }
  }
}
