import { describe, expect, it } from "vitest";
import { MAX_RESULT_BYTES, byteSize } from "../src/core/shape.js";
import { TOOLS, runTool, type ToolResult } from "../src/core/tools.js";
import { ctxFor, fixture, type Plan } from "./helpers.js";

const tool = (name: string) => {
  const t = TOOLS.find((x) => x.name === name);
  if (!t) throw new Error(name);
  return t;
};

async function call(plan: Plan, name: string, args: Record<string, unknown>, mode: "header" | "oauth" = "header") {
  const { ctx, fake } = ctxFor(plan, mode);
  const def = tool(name);
  const parsed = def.inputSchema.parse(args);
  const res = await runTool(def, parsed, ctx);
  return { res, urls: fake.urls, text: res.content[0]!.text, json: () => JSON.parse(res.content[0]!.text) };
}

const PLANS: Plan[] = ["basic", "pro", "enterprise"];

/** Every school/district object in a result carries a schoolDiggerUrl (R3). */
function expectLinks(json: any) {
  for (const s of json.schools ?? []) expect(s.schoolDiggerUrl).toMatch(/^https:\/\/www\.schooldigger\.com\//);
  for (const d of json.districts ?? []) expect(d.schoolDiggerUrl).toMatch(/^https:\/\/www\.schooldigger\.com\//);
  if (json.school) expect(json.school.schoolDiggerUrl).toMatch(/schooldigger\.com\/go\/WA\/schools\//);
  if (json.district) expect(json.district.schoolDiggerUrl).toMatch(/schooldigger\.com\/go\/WA\/district\//);
}

function expectFooter(json: any) {
  const keys = Object.keys(json);
  expect(json.source).toBe("SchoolDigger.com");
  expect(keys.slice(-2)).toEqual(["source", "dataYear"]);
  expect(json.dataYear).toBeGreaterThanOrEqual(2025);
}

describe("tool definitions (R2)", () => {
  it("has the 8 tools, each read-only with a title", () => {
    expect(TOOLS.map((t) => t.name)).toEqual([
      "search_schools", "get_school", "search_districts", "get_district",
      "school_rankings", "district_rankings", "district_for_address", "about_data",
    ]);
    for (const t of TOOLS) {
      expect(t.title.length).toBeGreaterThan(3);
      expect(t.description.length).toBeGreaterThan(40);
    }
  });
});

describe.each(PLANS)("%s plan, every endpoint", (plan) => {
  const cases: [string, Record<string, unknown>][] = [
    ["search_schools", { st: "WA", city: "Shoreline" }],
    ["get_school", { id: "530792001309", include: ["testScores", "rankHistory", "demographics", "finance", "outcomes", "reviews", "vaccination"] }],
    ["search_districts", { st: "WA", q: "Shoreline" }],
    ["get_district", { id: "5307920", include: ["testScores", "rankHistory", "demographics", "finance", "outcomes"] }],
    ["school_rankings", { st: "WA", level: "Elementary" }],
    ["district_rankings", { st: "WA" }],
  ];
  it.each(cases)("%s: one API call, links, footer, under 25 KB", async (name, args) => {
    const r = await call(plan, name, args);
    expect(r.res.isError).toBeUndefined();
    expect(r.urls).toHaveLength(1);
    expect(byteSize(r.text)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    const j = r.json();
    expectLinks(j);
    expectFooter(j);
  });
});

describe("plan notices (R4)", () => {
  it("Basic get_school include=testScores gets the Basic notice, with the plans link in header mode", async () => {
    const r = await call("basic", "get_school", { id: "530792001309", include: ["testScores"] });
    const j = r.json();
    expect(j.sections?.testScores).toBeUndefined();
    expect(j.notices).toContain(
      "Test scores are not included in the Basic plan; Pro includes 4 years, Enterprise 10. Plans: https://developer.schooldigger.com/plans",
    );
  });

  it("OAuth sessions get the same notice without the plans link", async () => {
    const j = (await call("basic", "get_school", { id: "530792001309", include: ["testScores", "finance"] }, "oauth")).json();
    expect(j.notices[0]).toBe("Test scores are not included in the Basic plan; Pro includes 4 years, Enterprise 10.");
    expect(JSON.stringify(j)).not.toContain("developer.schooldigger.com/plans");
  });

  it("a null section on a plan that includes it is 'not reported', not a plan limit", async () => {
    const j = (await call("enterprise", "get_school", { id: "530792001309", include: ["outcomes"] })).json();
    expect(j.notices).toEqual(["Graduation, dropout and chronic absenteeism rates: not reported for this school."]);
  });

  it("Pro outcomes: latest year only, a plan notice, and absenteeism marked as a data gap (claude.ai test 2026-12-07)", async () => {
    const f = fixture("pro", "school");
    f.body.graduationRates = [{ year: 2025, schoolGraduationRate: 92.7 }];
    f.body.dropoutRates = [{ year: 2025, schoolDropoutRate: 3.6 }];
    f.body.chronicAbsenteeismRates = null;
    const { ctx } = ctxFor("pro", "oauth", () => new Response(JSON.stringify(f.body)));
    const def = tool("get_school");
    const res = await runTool(def, def.inputSchema.parse({ id: "530792001317", include: ["outcomes"], years: 4 }), ctx);
    const j = JSON.parse(res.content[0]!.text);
    expect(j.notices).toEqual([
      "Graduation, dropout and chronic absenteeism rates: the Pro plan includes 1 year; Enterprise includes every available year.",
      "Chronic absenteeism rates: SchoolDigger has none for this school. Coverage varies by state; this is missing from SchoolDigger's data, not a plan limit.",
    ]);
  });

  it("Pro asking for 10 years of test scores gets 4 and a notice", async () => {
    // The trimmed fixture keeps 3 years; the live Pro record has 4 (2023-2026), the plan's cap.
    const f = fixture("pro", "school");
    const y2026 = f.body.testScores.filter((t: any) => t.year === 2026);
    f.body.testScores = [2026, 2025, 2024, 2023].flatMap((year) => y2026.map((t: any) => ({ ...t, year })));
    const { ctx } = ctxFor("pro", "header", () => new Response(JSON.stringify(f.body)));
    const def = tool("get_school");
    const res = await runTool(def, def.inputSchema.parse({ id: "530792001309", include: ["testScores"], years: 10 }), ctx);
    const j = JSON.parse(res.content[0]!.text);
    expect(j.notices).toEqual(["Test scores: the Pro plan includes 4 years; Enterprise includes 10 years. Plans: https://developer.schooldigger.com/plans"]);
    expect(new Set(j.sections.testScores.map((t: any) => t.year)).size).toBe(4);
  });

  it("a short history is not a plan limit: no notice when fewer years exist than the plan allows", async () => {
    const j = (await call("pro", "get_school", { id: "530792001309", include: ["testScores", "finance"], years: 10 })).json();
    expect(j.notices).toBeUndefined();
  });

  it("Enterprise gets no plan notices", async () => {
    const j = (await call("enterprise", "get_school", { id: "530792001309", include: ["testScores", "rankHistory", "finance"] })).json();
    expect(j.notices).toBeUndefined();
  });
});

describe("tool errors from the API (R4, R5)", () => {
  it("Basic search_schools nearAddress is a tool error with the API's text", async () => {
    const r = await call("basic", "search_schools", { nearAddress: "17401 Ballinger Way NE Lake Forest Park WA 98155" });
    expect(r.res.isError).toBe(true);
    expect(r.text).toBe("'nearAddress' is available at the Pro and Enterprise levels Plans: https://developer.schooldigger.com/plans");
  });

  it("Pro search_schools nearAddress works", async () => {
    const r = await call("pro", "search_schools", { nearAddress: "17401 Ballinger Way NE Lake Forest Park WA 98155", distanceMiles: 2 });
    expect(r.res.isError).toBeUndefined();
    const j = r.json();
    expect(j.total).toBe(20);
    expect(j.schools[0].distanceMiles).toBeGreaterThan(0);
    expect(new URL(r.urls[0]!).searchParams.get("distanceMiles")).toBe("2");
  });

  it("Pro district_for_address is a tool error (Enterprise only)", async () => {
    const r = await call("pro", "district_for_address", { address: "17401 Ballinger Way NE Lake Forest Park WA 98155" }, "oauth");
    expect(r.res.isError).toBe(true);
    expect(r.text).toBe("'isInBoundaryOnly' is available at the Enterprise level");
  });

  it("Enterprise district_for_address returns Shoreline School District", async () => {
    const r = await call("enterprise", "district_for_address", { address: "17401 Ballinger Way NE Lake Forest Park WA 98155" });
    const j = r.json();
    expect(j.districts).toHaveLength(1);
    expect(j.districts[0]).toMatchObject({ id: "5307920", name: "Shoreline School District", containsAddress: true });
    const u = new URL(r.urls[0]!);
    expect(u.searchParams.get("isInBoundaryOnly")).toBe("true");
  });
});

describe("shaping (R3)", () => {
  it("get_district never returns the boundary polyline", async () => {
    for (const plan of PLANS) {
      const r = await call(plan, "get_district", { id: "5307920", include: ["testScores", "rankHistory", "demographics", "finance", "outcomes"] });
      expect(r.text).not.toContain("polyline");
      expect(r.text).not.toContain("boundary");
    }
  });

  it("the full school record links urlSchoolDigger, and url is the school's website", async () => {
    const j = (await call("pro", "get_school", { id: "530792001309" })).json();
    expect(j.school.schoolDiggerUrl).toBe(fixture("pro", "school").body.urlSchoolDigger);
    expect(j.school.website).toBeUndefined(); // the API has url: null for this school
  });

  it("test scores default to the latest year and keep school, district and state values", async () => {
    const j = (await call("enterprise", "get_school", { id: "530792001309", include: ["testScores"] })).json();
    const years = new Set(j.sections.testScores.map((t: any) => t.year));
    expect([...years]).toEqual([2026]);
    const row = j.sections.testScores[0];
    expect(row.school).toBeDefined();
    expect(row.district).toBeDefined();
    expect(row.state).toBeDefined();
  });

  it("subject and grade filters", async () => {
    const j = (await call("enterprise", "get_school", { id: "530792001309", include: ["testScores"], subject: "math", grade: "3" })).json();
    expect(j.sections.testScores.length).toBeGreaterThan(0);
    for (const t of j.sections.testScores) {
      expect(t.subject.toLowerCase()).toContain("math");
      expect(t.grade).toBe("3");
    }
  });

  it("range, suppressed and derived values keep their status objects", async () => {
    const f = fixture("enterprise", "school");
    const row = structuredClone(f.body.testScores.find((t: any) => t.year === 2026));
    row.schoolTestScore = {
      studentsTested: 48,
      percentMetStandard: { status: "range", low: 0, high: 10 },
      percentTier3: { status: "derived", value: 8 },
      percentTier4: { status: "suppressed" },
    };
    f.body.testScores = [row];
    const { ctx } = ctxFor("enterprise", "header", () => new Response(JSON.stringify(f.body)));
    const res = await runTool(tool("get_school"), tool("get_school").inputSchema.parse({ id: "530792001309", include: ["testScores"] }), ctx);
    const j = JSON.parse(res.content[0]!.text);
    expect(j.sections.testScores[0].school).toEqual(row.schoolTestScore);
  });

  it("vaccination keeps the headline vaccine's figures, compact, and counts the rest", async () => {
    const f = fixture("basic", "school");
    const first = f.body.vaccination.figures[0];
    f.body.vaccination.figures.push({ ...structuredClone(first), antigen: "MMR" });
    const { ctx } = ctxFor("basic", "header", () => new Response(JSON.stringify(f.body)));
    const def = tool("get_school");
    const j = JSON.parse((await runTool(def, def.inputSchema.parse({ id: "530792001309", include: ["vaccination"] }), ctx)).content[0]!.text);
    expect(j.sections.vaccination.headline.antigen.code).toBe("ALL");
    expect(j.sections.vaccination.figures.every((x: any) => x.antigen === "ALL")).toBe(true);
    expect(j.sections.vaccination.figures[0].school).toBe(first.school.pct);
    expect(j.notices).toEqual(["Vaccination: 1 per-vaccine figures left out; the school's SchoolDigger page has them."]);
  });

  it("district_rankings reports the ranked total from rankOf (the API's numberOfDistricts is the page size)", async () => {
    const j = (await call("pro", "district_rankings", { st: "WA" })).json();
    expect(j.rankedDistricts).toBe(238);
    expect(j.pages).toBe(24);
    expect(j.districts[0]).toMatchObject({ rank: 1, name: "Mercer Island School District" });
  });

  it("school_rankings rows", async () => {
    const j = (await call("enterprise", "school_rankings", { st: "wa", level: "Elementary", perPage: 3 })).json();
    expect(j.state).toBe("WA");
    expect(j.rankYear).toBe(2026);
    expect(j.schools[0]).toMatchObject({ rank: 1, stars: 5 });
  });
});

describe("about_data", () => {
  it.each(["rankings", "testScores", "suppression", "coverage"])("%s makes no API call", async (topic) => {
    const r = await call("basic", "about_data", { topic });
    expect(r.urls).toHaveLength(0);
    expect(r.text.length).toBeGreaterThan(200);
  });

  it("coverage links plans only in direct-key sessions", async () => {
    expect((await call("pro", "about_data", { topic: "coverage" })).text).toContain("developer.schooldigger.com/plans");
    expect((await call("pro", "about_data", { topic: "coverage" }, "oauth")).text).not.toContain("developer.schooldigger.com/plans");
  });
});

describe("no plan links in OAuth mode (R4, ChatGPT rule)", () => {
  // Every tool on every plan, asking for everything; Basic hits every plan notice and plan error.
  const ALL: [string, Record<string, unknown>][] = [
    ["search_schools", { st: "WA", city: "Shoreline" }],
    ["search_schools", { nearAddress: "17401 Ballinger Way NE Lake Forest Park WA 98155" }],
    ["get_school", { id: "530792001309", include: ["testScores", "rankHistory", "demographics", "finance", "outcomes", "reviews", "vaccination"], years: 10 }],
    ["search_districts", { st: "WA", q: "Shoreline" }],
    ["get_district", { id: "5307920", include: ["testScores", "rankHistory", "demographics", "finance", "outcomes"], years: 10 }],
    ["school_rankings", { st: "WA", level: "Elementary" }],
    ["district_rankings", { st: "WA" }],
    ["district_for_address", { address: "17401 Ballinger Way NE Lake Forest Park WA 98155" }],
    ["about_data", { topic: "coverage" }],
  ];
  it.each(PLANS)("%s: no plans URL in any OAuth result; header mode shows it somewhere", async (plan) => {
    let headerLinks = 0;
    for (const [name, args] of ALL) {
      expect((await call(plan, name, args, "oauth")).text).not.toMatch(/developer\.schooldigger\.com\/plans/);
      if ((await call(plan, name, args, "header")).text.includes("developer.schooldigger.com/plans")) headerLinks++;
    }
    expect(headerLinks).toBeGreaterThan(0);
  });
});

describe("input validation", () => {
  it("rejects bad ids and perPage over 25", () => {
    expect(() => tool("get_school").inputSchema.parse({ id: "123" })).toThrow();
    expect(() => tool("search_schools").inputSchema.parse({ st: "WA", perPage: 26 })).toThrow();
  });

  it("nearAddress and lat/long together is a tool error with no API call", async () => {
    const r = await call("pro", "search_schools", { nearAddress: "1 Main St Seattle WA 98101", nearLatitude: 47, nearLongitude: -122 });
    expect(r.res.isError).toBe(true);
    expect(r.urls).toHaveLength(0);
  });
});

export type { ToolResult };
