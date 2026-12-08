/**
 * The 8 tools (R2). All read-only. Each tool call makes at most one API call (R0);
 * about_data makes none. No Cloudflare-specific code: a local stdio package can reuse this (D3).
 */
import { z } from "zod";
import type { ApiClient } from "./api.js";
import { ToolError } from "./errors.js";
import {
  notReported,
  planYears,
  sectionNotice,
  withPlansLink,
  type PlanTier,
  type SectionKey,
  type SessionMode,
} from "./plans.js";
import {
  capResult,
  distinctYears,
  districtOverview,
  districtRank,
  districtSummary,
  districtYearly,
  filterTestScores,
  finish,
  latestYears,
  schoolOverview,
  schoolRank,
  schoolSummary,
  schoolYearly,
  testScoreRow,
  vaccinationSection,
} from "./shape.js";
import { aboutData } from "./texts.js";
import { PLANS_URL } from "./version.js";

export interface ToolContext {
  api: ApiClient;
  tier: PlanTier;
  mode: SessionMode;
  /** Called when the API refuses the key itself (401/403): the worker drops its cached approval. */
  onKeyProblem?: () => void;
  /** R9: one call per tool result (bytes = UTF-8 bytes of the result text). Never receives arguments or result text. */
  observe?: (e: { tool: string; ok: boolean; bytes: number; ms: number }) => void;
}

export interface ToolResult {
  [k: string]: unknown;
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

export interface ToolDef<S extends z.ZodObject = z.ZodObject> {
  name: string;
  title: string;
  description: string;
  inputSchema: S;
  run: (args: z.infer<S>, ctx: ToolContext) => Promise<string>;
}

export const ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

const st = z
  .string()
  .regex(/^[A-Za-z]{2}$/, "Two-letter state code, e.g. WA")
  .transform((s) => s.toUpperCase());
const page = z.number().int().min(1).default(1).describe("Page number (default 1).");
const perPage = z.number().int().min(1).max(25).default(10).describe("Results per page (default 10, max 25).");
const years = z.number().int().min(1).max(10).optional();

const SCHOOL_SECTIONS = ["testScores", "rankHistory", "demographics", "finance", "outcomes", "reviews", "vaccination"] as const;
const DISTRICT_SECTIONS = ["testScores", "rankHistory", "demographics", "finance", "outcomes"] as const;

/** Appends the plans link to the API's "available at the ... level" errors in direct-key sessions (R4). */
function planErrorLink(e: unknown, mode: SessionMode): unknown {
  if (e instanceof ToolError && /is available at the .* level/i.test(e.message)) {
    return new ToolError(withPlansLink(e.message, mode, PLANS_URL), e.keyProblem);
  }
  return e;
}

type Rec = Record<string, any>;

// ---------- search_schools ----------
const searchSchoolsSchema = z.object({
  q: z.string().min(1).optional().describe("Matches school name or city."),
  st: st.optional().describe("Two-letter state. Required unless you give districtId or a location search."),
  city: z.string().optional().describe("Schools in this city (exact city name). Use with st."),
  zip: z.string().regex(/^\d{5}$/).optional().describe("5-digit ZIP code."),
  districtId: z.string().regex(/^\d{7}$/).optional().describe("7-digit SchoolDigger district ID."),
  level: z
    .enum(["Elementary", "Middle", "High", "Alt", "Public", "Private"])
    .optional()
    .describe("Elementary, Middle, High or Alt (alternative) schools; Public for all public schools; Private for private schools."),
  nearAddress: z
    .string()
    .min(5)
    .optional()
    .describe("Pro and Enterprise plans. A full street address (number, street, city, state, ZIP). A city alone finds nothing: use city and st instead."),
  nearLatitude: z.number().min(-90).max(90).optional().describe("Pro and Enterprise plans. Use with nearLongitude."),
  nearLongitude: z.number().min(-180).max(180).optional().describe("Pro and Enterprise plans. Use with nearLatitude."),
  distanceMiles: z.number().int().min(1).max(50).optional().describe("Radius for a location search (default 5)."),
  isCharter: z.boolean().optional().describe("Pro and Enterprise plans."),
  isMagnet: z.boolean().optional().describe("Pro and Enterprise plans."),
  isVirtual: z.boolean().optional().describe("Pro and Enterprise plans."),
  sortBy: z.enum(["name", "distance", "rank"]).default("name").describe("name, distance (location searches) or rank (best first)."),
  page,
  perPage,
});

const searchSchools: ToolDef<typeof searchSchoolsSchema> = {
  name: "search_schools",
  title: "Search schools",
  description:
    "Find U.S. K-12 schools by name, state, city, ZIP, district, level or location. Returns IDs for get_school, with each school's level, grades, address, district, latest SchoolDigger rank, enrollment and schoolDiggerUrl. " +
    "Location search (nearAddress or nearLatitude/nearLongitude) and the charter/magnet/virtual filters need a Pro or Enterprise plan.",
  inputSchema: searchSchoolsSchema,
  async run(a, ctx) {
    const hasLatLong = a.nearLatitude !== undefined || a.nearLongitude !== undefined;
    if (a.nearAddress && hasLatLong) throw new ToolError("Give nearAddress or nearLatitude/nearLongitude, not both.");
    if (hasLatLong && (a.nearLatitude === undefined || a.nearLongitude === undefined))
      throw new ToolError("nearLatitude and nearLongitude go together.");
    const location = !!a.nearAddress || hasLatLong;
    const sort = { name: "schoolname", distance: "distance", rank: "rank" }[a.sortBy];
    if (a.sortBy === "distance" && !location) throw new ToolError("sortBy distance needs nearAddress or nearLatitude/nearLongitude.");
    const r = await ctx.api.get<Rec>("/schools", {
      q: a.q,
      st: a.st,
      city: a.city,
      zip: a.zip,
      districtID: a.districtId,
      level: a.level,
      nearAddress: a.nearAddress,
      nearLatitude: a.nearLatitude,
      nearLongitude: a.nearLongitude,
      distanceMiles: location ? (a.distanceMiles ?? 5) : undefined,
      isCharter: a.isCharter,
      isMagnet: a.isMagnet,
      isVirtual: a.isVirtual,
      sortBy: sort,
      page: a.page,
      perPage: a.perPage,
    });
    const notices: string[] = [];
    const total = r.numberOfSchools ?? 0;
    if (a.nearAddress && total === 0)
      notices.push("No schools found near that address. nearAddress needs a full street address (number, street, city, state, ZIP); for a whole city use city and st.");
    return capResult(
      finish({ total, page: a.page, pages: r.numberOfPages, schools: (r.schoolList ?? []).map(schoolSummary) }, notices),
    );
  },
};

// ---------- get_school / get_district ----------
type Kind = "school" | "district";

function buildSections(rec: Rec, kind: Kind, include: readonly string[], a: { years?: number; subject?: string; grade?: string }, ctx: ToolContext) {
  const sections: Rec = {};
  const notices: string[] = [];
  const nc = { tier: ctx.tier, mode: ctx.mode };
  const planNotice = (s: SectionKey, requested: number) => {
    const n = sectionNotice(s, requested, nc);
    if (n) notices.push(withPlansLink(n, ctx.mode, PLANS_URL));
  };
  /** Plan notice for years only when the plan cap was what limited the answer (not a short history). */
  const yearsNotice = (s: SectionKey, want: number, rows: Rec[]) => {
    if (want > planYears(ctx.tier, s) && distinctYears(rows) >= planYears(ctx.tier, s)) planNotice(s, want);
  };
  const yearsFor = (s: SectionKey) => a.years ?? (s === "testScores" ? 1 : 3);
  const missing = (s: SectionKey) => notices.push(notReported(s, kind));

  /** Years-keyed section: plan notice when the plan doesn't include it or gives fewer years than asked and fewer came back. */
  const yearly = (s: SectionKey, rows: Rec[] | null | undefined, map: (rows: Rec[]) => unknown[]) => {
    const want = yearsFor(s);
    if (planYears(ctx.tier, s) === 0) {
      planNotice(s, want);
      return undefined;
    }
    if (!Array.isArray(rows) || rows.length === 0) {
      missing(s);
      return undefined;
    }
    const kept = latestYears(rows, want);
    yearsNotice(s, want, rows);
    return map(kept);
  };

  for (const s of include) {
    switch (s) {
      case "testScores": {
        if (planYears(ctx.tier, "testScores") === 0) {
          planNotice("testScores", yearsFor("testScores"));
          break;
        }
        const all = Array.isArray(rec.testScores) ? (rec.testScores as Rec[]) : [];
        if (all.length === 0) {
          missing("testScores");
          break;
        }
        const filtered = filterTestScores(all, a.subject, a.grade);
        if (filtered.length === 0) {
          notices.push(`No test scores match subject "${a.subject ?? ""}" grade "${a.grade ?? ""}". Subjects reported: ${[...new Set(all.map((t) => t.subject))].join(", ")}.`);
          break;
        }
        const want = yearsFor("testScores");
        yearsNotice("testScores", want, filtered);
        sections.testScores = latestYears(filtered, want).map(testScoreRow);
        break;
      }
      case "rankHistory":
        sections.rankHistory = yearly("rankHistory", rec.rankHistory, (rows) =>
          rows.map((r) => (kind === "school" ? schoolRank(r) : districtRank(r))),
        );
        break;
      case "demographics":
        sections.demographics = yearly("demographics", kind === "school" ? rec.schoolYearlyDetails : rec.districtYearlyDetails, (rows) =>
          kind === "school" ? schoolYearly(rows) : districtYearly(rows),
        );
        break;
      case "finance":
        sections.finance = yearly("finance", rec.finance, (rows) => rows);
        break;
      case "outcomes": {
        if (planYears(ctx.tier, "outcomes") === 0) {
          planNotice("outcomes", yearsFor("outcomes"));
          break;
        }
        const want = yearsFor("outcomes");
        const parts: [string, unknown][] = [
          ["graduationRates", rec.graduationRates],
          ["dropoutRates", rec.dropoutRates],
          ["chronicAbsenteeismRates", rec.chronicAbsenteeismRates],
        ];
        let any = false;
        const yearsSeen: Rec[] = [];
        for (const [k, v] of parts) {
          if (Array.isArray(v) && v.length) {
            sections[k] = latestYears(v as Rec[], want);
            yearsSeen.push(...(v as Rec[]));
            any = true;
          }
        }
        if (!any) missing("outcomes");
        else {
          yearsNotice("outcomes", want, yearsSeen);
          if (!(Array.isArray(rec.chronicAbsenteeismRates) && rec.chronicAbsenteeismRates.length))
            notices.push(`Chronic absenteeism rates: SchoolDigger has none for this ${kind}. Coverage varies by state; this is missing from SchoolDigger's data, not a plan limit.`);
        }
        break;
      }
      case "reviews": {
        const rv = Array.isArray(rec.reviews) ? (rec.reviews as Rec[]) : [];
        if (rv.length === 0) notices.push(`Reviews: none posted for this ${kind}.`);
        else {
          const newest = [...rv].sort((x, y) => Date.parse(y.submitDate) - Date.parse(x.submitDate)).slice(0, 10);
          sections.reviews = newest;
          if (rv.length > newest.length) notices.push(`Reviews: showing the newest ${newest.length} of ${rv.length}.`);
        }
        break;
      }
      case "vaccination":
        if (rec.vaccination) {
          const v = vaccinationSection(rec.vaccination);
          sections.vaccination = v.section;
          if (v.omitted) notices.push(`Vaccination: ${v.omitted} per-vaccine figures left out; the school's SchoolDigger page has them.`);
        }
        else notices.push(`Vaccination: not published for this ${kind} (SchoolDigger has vaccination data for schools in 28 states).`);
        break;
    }
  }
  for (const k of Object.keys(sections)) if (sections[k] === undefined) delete sections[k];
  return { sections, notices };
}

const getSchoolSchema = z.object({
  id: z.string().regex(/^\d{12}$/, "12-digit SchoolDigger school ID").describe("12-digit school ID from search_schools."),
  include: z
    .array(z.enum(SCHOOL_SECTIONS))
    .default([])
    .describe(
      "Extra sections (default: overview only). testScores: Pro and Enterprise. finance: Pro and Enterprise. outcomes (graduation, dropout, chronic absenteeism): Pro gets the latest year, Enterprise every year. rankHistory, demographics, reviews, vaccination: every plan (Basic: 2 years of ranks, 1 year of demographics).",
    ),
  years: years.describe("Years per section (default 1 for testScores, 3 for the rest; max 10). Plans cap it: Pro 4 years of test scores."),
  subject: z.string().optional().describe("Test scores: subject filter, e.g. Math or English."),
  grade: z.string().optional().describe("Test scores: grade filter, e.g. 3, 8 or 11."),
});

const getSchool: ToolDef<typeof getSchoolSchema> = {
  name: "get_school",
  title: "Get school details",
  description:
    "One school's profile: overview (address, phone, website, type, locale, district, latest rank and demographics) plus the sections you ask for in include: testScores, rankHistory, demographics, finance, outcomes, reviews, vaccination. Test scores keep school, district and state values; ranges and suppressed values keep their status objects (see about_data).",
  inputSchema: getSchoolSchema,
  async run(a, ctx) {
    const rec = await ctx.api.get<Rec>(`/schools/${a.id}`, { includeRanges: true });
    const { sections, notices } = buildSections(rec, "school", a.include, a, ctx);
    const body: Rec = { school: schoolOverview(rec) };
    if (Object.keys(sections).length) body.sections = sections;
    return capResult(finish(body, notices));
  },
};

// ---------- search_districts ----------
const searchDistrictsSchema = z.object({
  q: z.string().min(1).optional().describe("Matches district name or city."),
  st: st.optional().describe("Two-letter state. Required unless you give nearLatitude/nearLongitude."),
  city: z.string().optional().describe("Districts in this city (exact city name). Use with st."),
  zip: z.string().regex(/^\d{5}$/).optional().describe("5-digit ZIP code."),
  nearLatitude: z.number().min(-90).max(90).optional().describe("Pro and Enterprise plans. Use with nearLongitude."),
  nearLongitude: z.number().min(-180).max(180).optional().describe("Pro and Enterprise plans."),
  distanceMiles: z.number().int().min(1).max(50).optional().describe("Radius for a latitude/longitude search (API default 50)."),
  sortBy: z.enum(["name", "distance", "rank"]).default("name").describe("name, distance (latitude/longitude searches) or rank (best first)."),
  page,
  perPage,
});

const searchDistricts: ToolDef<typeof searchDistrictsSchema> = {
  name: "search_districts",
  title: "Search districts",
  description:
    "Find U.S. school districts by name, state, city, ZIP or latitude/longitude. Returns IDs for get_district, with grades, school counts, enrollment, latest rank and schoolDiggerUrl. " +
    "Latitude/longitude search needs a Pro or Enterprise plan. To find the district that serves a street address, use district_for_address (Enterprise).",
  inputSchema: searchDistrictsSchema,
  async run(a, ctx) {
    const hasLatLong = a.nearLatitude !== undefined || a.nearLongitude !== undefined;
    if (hasLatLong && (a.nearLatitude === undefined || a.nearLongitude === undefined))
      throw new ToolError("nearLatitude and nearLongitude go together.");
    if (a.sortBy === "distance" && !hasLatLong) throw new ToolError("sortBy distance needs nearLatitude/nearLongitude.");
    const r = await ctx.api.get<Rec>("/districts", {
      q: a.q,
      st: a.st,
      city: a.city,
      zip: a.zip,
      nearLatitude: a.nearLatitude,
      nearLongitude: a.nearLongitude,
      distanceMiles: hasLatLong ? a.distanceMiles : undefined,
      sortBy: { name: "districtname", distance: "distance", rank: "rank" }[a.sortBy],
      page: a.page,
      perPage: a.perPage,
    });
    return capResult(
      finish({ total: r.numberOfDistricts ?? 0, page: a.page, pages: r.numberOfPages, districts: (r.districtList ?? []).map(districtSummary) }),
    );
  },
};

// ---------- get_district ----------
const getDistrictSchema = z.object({
  id: z.string().regex(/^\d{7}$/, "7-digit SchoolDigger district ID").describe("7-digit district ID from search_districts."),
  include: z
    .array(z.enum(DISTRICT_SECTIONS))
    .default([])
    .describe("Extra sections (default: overview only). testScores, finance and outcomes: Pro and Enterprise. rankHistory and demographics (enrollment and staffing): every plan."),
  years: years.describe("Years per section (default 1 for testScores, 3 for the rest; max 10)."),
  subject: z.string().optional().describe("Test scores: subject filter."),
  grade: z.string().optional().describe("Test scores: grade filter."),
});

const getDistrict: ToolDef<typeof getDistrictSchema> = {
  name: "get_district",
  title: "Get district details",
  description:
    "One district's profile: overview (address, phone, grades, school counts, latest enrollment, staffing and rank) plus the sections you ask for in include: testScores, rankHistory, demographics, finance, outcomes. The attendance boundary map is not returned.",
  inputSchema: getDistrictSchema,
  async run(a, ctx) {
    const rec = await ctx.api.get<Rec>(`/districts/${a.id}`, { includeRanges: true });
    const { sections, notices } = buildSections(rec, "district", a.include, a, ctx);
    const body: Rec = { district: districtOverview(rec) };
    if (Object.keys(sections).length) body.sections = sections;
    return capResult(finish(body, notices));
  },
};

// ---------- rankings ----------
function rankYearEntry(history: Rec[] | undefined, year: number | undefined): Rec | undefined {
  if (!Array.isArray(history)) return undefined;
  return history.find((h) => h.year === year) ?? history[0];
}

const schoolRankingsSchema = z.object({
  st: st.describe("Two-letter state, e.g. WA."),
  level: z.enum(["Elementary", "Middle", "High"]).describe("Ranking list: Elementary, Middle or High."),
  year: z.number().int().min(2000).max(2100).optional().describe("Ranking year (default: latest)."),
  page,
  perPage,
});

const schoolRankings: ToolDef<typeof schoolRankingsSchema> = {
  name: "school_rankings",
  title: "School rankings",
  description:
    "SchoolDigger's statewide school ranking list for one state and level, best first. Ranks come from state test scores only (Average Standard Score; see about_data rankings).",
  inputSchema: schoolRankingsSchema,
  async run(a, ctx) {
    const r = await ctx.api.get<Rec>(`/rankings/schools/${a.st}`, { level: a.level, year: a.year, page: a.page, perPage: a.perPage });
    const schools = (r.schoolList ?? []).map((s: Rec) => {
      const h = rankYearEntry(s.rankHistory, r.rankYear);
      return {
        rank: h?.rank,
        of: h?.rankOf,
        id: s.schoolid,
        name: s.schoolName,
        city: s.address?.city,
        district: s.district?.districtName,
        stars: h?.rankStars,
        statewidePercentile: h?.rankStatewidePercentage,
        averageStandardScore: h?.averageStandardScore,
        schoolDiggerUrl: s.url,
      };
    });
    return capResult(
      finish({ state: a.st, level: a.level, rankYear: r.rankYear, rankYearsAvailable: r.rankYearsAvailable, total: r.numberOfSchools, page: a.page, pages: r.numberOfPages, schools }),
    );
  },
};

const districtRankingsSchema = z.object({
  st: st.describe("Two-letter state, e.g. WA."),
  year: z.number().int().min(2000).max(2100).optional().describe("Ranking year (default: latest)."),
  page,
  perPage,
});

const districtRankings: ToolDef<typeof districtRankingsSchema> = {
  name: "district_rankings",
  title: "District rankings",
  description:
    "SchoolDigger's statewide district ranking list for one state, best first. A district's rank comes from its schools' test-score ranks (see about_data rankings).",
  inputSchema: districtRankingsSchema,
  async run(a, ctx) {
    const r = await ctx.api.get<Rec>(`/rankings/districts/${a.st}`, { year: a.year, page: a.page, perPage: a.perPage });
    const districts = (r.districtList ?? []).map((d: Rec) => {
      const h = rankYearEntry(d.rankHistory, r.rankYear);
      return {
        rank: h?.rank,
        of: h?.rankOf,
        id: d.districtID,
        name: d.districtName,
        city: d.address?.city,
        stars: h?.rankStars,
        statewidePercentile: h?.rankStatewidePercentage,
        schoolDiggerUrl: d.url,
      };
    });
    // The API's numberOfDistricts/numberOfPages on this endpoint describe the page, not the list;
    // rankOf is the number of ranked districts.
    const rankedDistricts = districts[0]?.of;
    return capResult(
      finish({
        state: a.st,
        rankYear: r.rankYear,
        rankYearsAvailable: r.rankYearsAvailable,
        rankedDistricts,
        page: a.page,
        pages: rankedDistricts ? Math.ceil(rankedDistricts / a.perPage) : undefined,
        districts,
      }),
    );
  },
};

// ---------- district_for_address ----------
const districtForAddressSchema = z.object({
  address: z.string().min(5).describe("Full U.S. street address, e.g. 123 Main St AnyTown CA 90001."),
});

const districtForAddress: ToolDef<typeof districtForAddressSchema> = {
  name: "district_for_address",
  title: "District for an address",
  description:
    "The school district (or districts) whose attendance boundary contains a street address. Enterprise plan only.",
  inputSchema: districtForAddressSchema,
  async run(a, ctx) {
    const r = await ctx.api.get<Rec>("/districts", { boundaryAddress: a.address, isInBoundaryOnly: true });
    const districts = (r.districtList ?? []).map(districtSummary);
    const notices = districts.length ? [] : ["No district boundary contains that address. Check the address, or search by city with search_districts."];
    return capResult(finish({ address: a.address, districts }, notices));
  },
};

// ---------- about_data ----------
const aboutDataSchema = z.object({
  topic: z.enum(["rankings", "testScores", "suppression", "coverage"]).describe("rankings, testScores, suppression or coverage."),
});

const aboutDataTool: ToolDef<typeof aboutDataSchema> = {
  name: "about_data",
  title: "About SchoolDigger data",
  description:
    "Explains SchoolDigger data without calling the API: how rankings are computed, what test-score fields mean, how ranges, suppressed and derived values work, and what each plan covers.",
  inputSchema: aboutDataSchema,
  async run(a, ctx) {
    return aboutData(a.topic, ctx.mode);
  },
};

export const TOOLS: ToolDef<any>[] = [
  searchSchools,
  getSchool,
  searchDistricts,
  getDistrict,
  schoolRankings,
  districtRankings,
  districtForAddress,
  aboutDataTool,
];

const utf8Bytes = (s: string) => new TextEncoder().encode(s).byteLength;

/** Runs one tool with the error handling every tool shares (R4, R5). */
export async function runTool(def: ToolDef<any>, args: unknown, ctx: ToolContext): Promise<ToolResult> {
  const t0 = Date.now();
  try {
    const text = await def.run(args as never, ctx);
    ctx.observe?.({ tool: def.name, ok: true, bytes: utf8Bytes(text), ms: Date.now() - t0 });
    return { content: [{ type: "text", text }] };
  } catch (e) {
    const err = planErrorLink(e, ctx.mode);
    if (err instanceof ToolError) {
      if (err.keyProblem) ctx.onKeyProblem?.();
      ctx.observe?.({ tool: def.name, ok: false, bytes: utf8Bytes(err.message), ms: Date.now() - t0 });
      return { content: [{ type: "text", text: err.message }], isError: true };
    }
    ctx.observe?.({ tool: def.name, ok: false, bytes: 0, ms: Date.now() - t0 });
    return { content: [{ type: "text", text: "Unexpected error in the SchoolDigger MCP server." }], isError: true };
  }
}
