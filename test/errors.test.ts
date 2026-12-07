import { describe, expect, it } from "vitest";
import { UNAVAILABLE, ToolError, mapApiError, parseApiError } from "../src/core/errors.js";
import { fakeApi, fixture } from "./helpers.js";

const NOW = new Date("2026-12-07T19:00:00Z");

describe("error mapping (R5)", () => {
  it("reads the API's JSON error even with Content-Type text/plain", () => {
    const f = fixture("basic", "near");
    expect(f.headers["content-type"]).toMatch(/text\/plain/);
    expect(parseApiError(JSON.stringify(f.body))?.description).toBe("'nearAddress' is available at the Pro and Enterprise levels");
  });

  it("passes a 400's description through", () => {
    const f = fixture("pro", "boundary");
    const e = mapApiError(400, new Headers(f.headers), JSON.stringify(f.body));
    expect(e.message).toBe("'isInBoundaryOnly' is available at the Enterprise level");
  });

  it("429 on the minute limit gives the limit and reset seconds", () => {
    const h = new Headers({ "x-rate-limit-limit": "100", "x-rate-limit-remaining": "0", "x-rate-limit-reset": "30", "x-dayrate-limit-remaining": "4000" });
    const e = mapApiError(429, h, '{"code":429,"message":"Too Many Requests","description":"usage limits"}', NOW);
    expect(e.message).toBe("Rate limit reached: this key allows 100 calls a minute. It resets in 30 seconds (2026-12-07T19:00:30Z).");
  });

  it("429 on a used-up daily quota gives the period and reset time", () => {
    const h = new Headers({ "x-rate-limit-limit": "100", "x-rate-limit-remaining": "99", "x-dayrate-limit-limit": "5000", "x-dayrate-limit-remaining": "0", "x-dayrate-limit-reset": "3600" });
    const e = mapApiError(429, h, '{"code":429,"message":"Too Many Requests","description":"x"}', NOW);
    expect(e.message).toBe("The daily API quota for this key is used up (5000 calls per day). It resets in 3600 seconds (2026-12-07T20:00:00Z).");
  });

  it("429 on a monthly quota", () => {
    const h = new Headers({ "x-monthrate-limit-limit": "100000", "x-monthrate-limit-remaining": "0", "x-monthrate-limit-reset": "60" });
    expect(mapApiError(429, h, "{}", NOW).message).toMatch(/^The monthly API quota/);
  });

  it("401/403 are key problems; referrer refusals get the R8 text", () => {
    const e = mapApiError(401, new Headers(), '{"code":401,"message":"Unauthorized","description":"application key is invalid"}');
    expect(e.keyProblem).toBe(true);
    const r = mapApiError(401, new Headers(), '{"code":401,"message":"Unauthorized","description":"referrer \\"x\\" is not allowed"}');
    expect(r.message).toMatch(/without referrer or IP restrictions/);
  });
});

describe("ApiClient retries (R5)", () => {
  it("retries a 5xx once, then succeeds", async () => {
    let n = 0;
    const { api, urls } = fakeApi("pro", () => (++n === 1 ? new Response("<html>502 Bad Gateway</html>", { status: 502 }) : new Response('{"ok":1}')));
    await expect(api.get("/schools", { st: "WA" })).resolves.toEqual({ ok: 1 });
    expect(urls).toHaveLength(2);
  });

  it("gives 'temporarily unavailable' after the retry fails, for HTML error pages too", async () => {
    const { api, urls } = fakeApi("pro", () => new Response("<!DOCTYPE html><title>Azure</title>", { status: 503 }));
    await expect(api.get("/schools")).rejects.toThrow(UNAVAILABLE);
    expect(urls).toHaveLength(2);
    const html400 = fakeApi("pro", () => new Response("<html>Cloudflare</html>", { status: 403 }));
    await expect(html400.api.get("/schools")).rejects.toThrow(UNAVAILABLE);
  });

  it("does not retry a JSON 400", async () => {
    const f = fixture("basic", "near");
    const { api, urls } = fakeApi("basic", () => new Response(JSON.stringify(f.body), { status: 400, headers: f.headers }));
    await expect(api.get("/schools")).rejects.toBeInstanceOf(ToolError);
    expect(urls).toHaveLength(1);
  });

  it("sends the User-Agent and the key as query parameters", async () => {
    let ua = "";
    const { api } = fakeApi("pro", () => new Response("{}"));
    // Inspect the URL the client builds without calling out.
    const url = api.url("/schools", { st: "WA", q: undefined });
    expect(url).toBe("https://api.schooldigger.com/v3.1/schools?st=WA&appID=TESTID&appKey=TESTKEY");
    const spy = new (await import("../src/core/api.js")).ApiClient({
      baseUrl: "https://x", appId: "a", appKey: "b",
      fetch: (async (_u: unknown, init?: RequestInit) => { ua = String((init?.headers as Record<string, string>)["User-Agent"]); return new Response("{}"); }) as typeof fetch,
    });
    await spy.get("/schools");
    expect(ua).toMatch(/^schooldigger-mcp\/\d+\.\d+\.\d+$/);
  });
});
