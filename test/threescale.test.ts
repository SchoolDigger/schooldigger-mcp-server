import { describe, expect, it } from "vitest";
import { MESSAGES, authorize, decide, parseAuthorizeXml, ThreeScaleUnavailable } from "../src/core/threescale.js";
import { threescaleXml } from "./helpers.js";

const d = (name: string) => decide(parseAuthorizeXml(threescaleXml(name)));

describe("3scale authorize", () => {
  it("parses plan and hits", () => {
    const s = parseAuthorizeXml(threescaleXml("enterprise"));
    expect(s).toMatchObject({ kind: "status", authorized: true, plan: "Enterprise 2.0 (custom)" });
    expect(s.hits.map((h) => h.period)).toEqual(["day", "minute"]);
    expect(s.hits[0]).toMatchObject({ max: 100000, current: 424 });
  });

  it("approves paid plans with their tier", () => {
    expect(d("basic")).toMatchObject({ outcome: "approved", tier: "Basic" });
    expect(d("pro")).toMatchObject({ outcome: "approved", tier: "Pro" });
    expect(d("enterprise")).toMatchObject({ outcome: "approved", tier: "Enterprise" });
  });

  it("refuses Developer keys, even over their quota (D1)", () => {
    expect(d("developer")).toMatchObject({ outcome: "refused", reason: "developer" });
    expect(d("synthetic-developer-over-limit")).toMatchObject({ outcome: "refused", reason: "developer" });
    const m = d("developer");
    expect(m.outcome === "refused" && m.message).toMatch(/7-day free trial/);
  });

  it("refuses bad keys with our own text (never 3scale's, which echoes the key)", () => {
    const bad = d("bad-key");
    expect(bad).toMatchObject({ outcome: "refused", reason: "bad-key", message: MESSAGES.badKey });
    expect(JSON.stringify(bad)).not.toContain("WRONGKEY");
    expect(JSON.stringify(bad)).not.toContain("Basic");
    expect(d("not-found")).toMatchObject({ outcome: "refused", reason: "bad-key" });
  });

  it("lets usage-limit refusals through so the tool reports the quota (R5)", () => {
    expect(d("synthetic-usage-limits")).toMatchObject({ outcome: "approved", tier: "Pro", limited: true });
  });

  it("gives the R8 message for referrer-restricted keys", () => {
    expect(d("synthetic-referrer")).toMatchObject({ outcome: "refused", reason: "whitelisted" });
    expect(MESSAGES.whitelisted).toContain("Create an application without referrer or IP restrictions for AI assistants");
  });

  it("treats 409/404 XML as answers and only 5xx or empty bodies as outages", async () => {
    const f = (status: number, body: string) => (async () => new Response(body, { status })) as unknown as typeof fetch;
    const cfg = { providerKey: "pk", serviceId: "1" };
    await expect(authorize({ ...cfg, fetch: f(409, threescaleXml("bad-key")) }, "a", "b")).resolves.toMatchObject({ authorized: false });
    await expect(authorize({ ...cfg, fetch: f(404, threescaleXml("not-found")) }, "a", "b")).resolves.toMatchObject({ kind: "error" });
    await expect(authorize({ ...cfg, fetch: f(503, "<html>") }, "a", "b")).rejects.toBeInstanceOf(ThreeScaleUnavailable);
    await expect(authorize({ ...cfg, fetch: f(200, "") }, "a", "b")).rejects.toBeInstanceOf(ThreeScaleUnavailable);
  });

  it("uses the service token when set, else the provider key; neither is an outage", async () => {
    const urls: string[] = [];
    const f = (async (u: string) => {
      urls.push(String(u));
      return new Response(threescaleXml("pro"), { status: 200 });
    }) as unknown as typeof fetch;
    await authorize({ serviceToken: "st", providerKey: "pk", serviceId: "9", fetch: f }, "a", "b");
    await authorize({ providerKey: "pk", serviceId: "9", fetch: f }, "a", "b");
    expect(new URL(urls[0]!).searchParams.get("service_token")).toBe("st");
    expect(new URL(urls[0]!).searchParams.has("provider_key")).toBe(false);
    expect(new URL(urls[0]!).searchParams.get("service_id")).toBe("9");
    expect(new URL(urls[1]!).searchParams.get("provider_key")).toBe("pk");
    await expect(authorize({ serviceId: "9", fetch: f }, "a", "b")).rejects.toBeInstanceOf(ThreeScaleUnavailable);
  });

  it("a failed fetch or body read is rethrown with a fixed message (never the URL)", async () => {
    const throwing = (async (u: string) => {
      throw new Error(`boom ${u}`);
    }) as unknown as typeof fetch;
    const badBody = (async () => ({ status: 200, text: async () => Promise.reject(new Error("read https://x?provider_key=pk")) })) as unknown as typeof fetch;
    for (const f of [throwing, badBody]) {
      const e = await authorize({ providerKey: "pk", serviceId: "1", fetch: f }, "a", "b").catch((x: Error) => x);
      expect(e).toBeInstanceOf(ThreeScaleUnavailable);
      expect((e as Error).message).toBe("3scale unreachable");
    }
  });
});
