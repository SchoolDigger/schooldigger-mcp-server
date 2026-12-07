/**
 * Test helpers. API fixtures (test/fixtures/api/<plan>/*.json) were recorded 2026-12-07 with the
 * sample keys by tools/record-fixtures.mjs: keys stripped, large records trimmed.
 * 3scale fixtures (test/fixtures/threescale/*.xml) are recorded authorize answers with app IDs and
 * keys removed; developer.xml is the Developer-plan fixture (the server refuses Developer keys
 * before any API call, so there are no Developer API fixtures). Files named synthetic-* are not
 * recordings: they cover cases the sample keys can't produce. The usage-limit reason is the text the
 * API itself matches ("usage limits are exceeded"); the referrer reason is a best guess at 3scale's
 * wording, not verified live.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = dirname(fileURLToPath(import.meta.url));
const here = (rel: string) => join(DIR, rel);
import { ApiClient } from "../src/core/api.js";
import type { PlanTier, SessionMode } from "../src/core/plans.js";
import type { ToolContext } from "../src/core/tools.js";

export type Plan = "basic" | "pro" | "enterprise";
export type FixtureName =
  | "school"
  | "district"
  | "searchSchools"
  | "searchDistricts"
  | "rankSchools"
  | "rankDistricts"
  | "near"
  | "boundary";

export interface Fixture {
  status: number;
  headers: Record<string, string>;
  body: any;
}

export function fixture(plan: Plan, name: FixtureName): Fixture {
  return JSON.parse(readFileSync(here(`./fixtures/api/${plan}/${name}.json`), "utf8"));
}

export function threescaleXml(name: string): string {
  return readFileSync(here(`./fixtures/threescale/${name}.xml`), "utf8");
}

export function response(f: Fixture): Response {
  const body = typeof f.body === "string" ? f.body : JSON.stringify(f.body);
  return new Response(body, { status: f.status, headers: f.headers });
}

/** Picks the fixture a URL would have produced. */
export function fixtureFor(url: string): FixtureName {
  const u = new URL(url);
  const p = u.pathname;
  if (/\/schools\/\d{12}$/.test(p)) return "school";
  if (/\/districts\/\d{7}$/.test(p)) return "district";
  if (p.includes("/rankings/schools/")) return "rankSchools";
  if (p.includes("/rankings/districts/")) return "rankDistricts";
  if (p.endsWith("/schools")) return u.searchParams.has("nearAddress") ? "near" : "searchSchools";
  if (p.endsWith("/districts")) return u.searchParams.has("boundaryAddress") ? "boundary" : "searchDistricts";
  throw new Error("no fixture for " + p);
}

export interface FakeApi {
  api: ApiClient;
  urls: string[];
}

/** ApiClient whose fetch answers from the plan's fixtures (or a custom responder). */
export function fakeApi(plan: Plan, responder?: (url: string) => Response | Promise<Response>): FakeApi {
  const urls: string[] = [];
  const api = new ApiClient({
    baseUrl: "https://api.schooldigger.com",
    appId: "TESTID",
    appKey: "TESTKEY",
    retryDelayMs: 0,
    fetch: (async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      return responder ? responder(url) : response(fixture(plan, fixtureFor(url)));
    }) as typeof fetch,
  });
  return { api, urls };
}

export const TIER: Record<Plan, PlanTier> = { basic: "Basic", pro: "Pro", enterprise: "Enterprise" };

export function ctxFor(plan: Plan, mode: SessionMode = "header", responder?: (url: string) => Response | Promise<Response>) {
  const fake = fakeApi(plan, responder);
  const ctx: ToolContext = { api: fake.api, tier: TIER[plan], mode };
  return { ctx, fake };
}
