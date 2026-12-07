/**
 * Fixed plan table (R4). Source: the plans page and sample keys checked 2026-12-07
 * (docs/initiatives/mcp-server.md "Facts"). Plan notices come from this table, never from
 * nulls in API records. A plan change on the API side means updating this table
 * (the API behaviour this server relies on).
 */

export type PlanTier = "Basic" | "Pro" | "Enterprise" | "Other";

/** How the session signed in. Direct-key sessions may get the plans link; OAuth sessions never (R4). */
export type SessionMode = "header" | "oauth";

export interface PlanCoverage {
  /** Years of test scores, 0 = not included. */
  testScoreYears: number;
  rankHistoryYears: number;
  /** schoolYearlyDetails / districtYearlyDetails ("metrics"). */
  metricYears: number;
  finance: boolean;
  /** Years of graduation, dropout and chronic absenteeism rates, 0 = not included
   *  (Pro gets the latest year only: checked 2026-12-07, Pro 1 year vs Enterprise 5 for Shorewood HS). */
  outcomeYears: number;
  /** nearAddress / nearLatitude / nearLongitude / distanceMiles and isCharter/isMagnet/isVirtual filters. */
  locationSearch: boolean;
  /** /districts?boundaryAddress=...&isInBoundaryOnly=true */
  districtByAddress: boolean;
}

/** Large enough to mean "every year the API has". */
const ALL = 99;

export const PLAN_TABLE: Record<Exclude<PlanTier, "Other">, PlanCoverage> = {
  Basic: {
    testScoreYears: 0,
    rankHistoryYears: 2,
    metricYears: 1,
    finance: false,
    outcomeYears: 0,
    locationSearch: false,
    districtByAddress: false,
  },
  Pro: {
    testScoreYears: 4,
    rankHistoryYears: 4,
    metricYears: 8,
    finance: true,
    outcomeYears: 1,
    locationSearch: true,
    districtByAddress: false,
  },
  Enterprise: {
    testScoreYears: 10,
    rankHistoryYears: ALL,
    metricYears: ALL,
    finance: true,
    outcomeYears: ALL,
    locationSearch: true,
    districtByAddress: true,
  },
};

/**
 * Maps a 3scale plan name ("Basic (custom)", "Pro 2.0", "Enterprise 2.0 (custom)") to a tier.
 * Anything else (e.g. an Autocomplete plan) is "Other": no plan notices, the API's own answers stand.
 */
export function planTier(planName: string | null | undefined): PlanTier {
  const n = (planName ?? "").toLowerCase();
  if (/\benterprise\b/.test(n)) return "Enterprise";
  if (/autocomplete/.test(n)) return "Other";
  if (/^pro\b/.test(n) || /\bpro\b/.test(n)) return "Pro";
  if (/\bbasic\b/.test(n)) return "Basic";
  return "Other";
}

/** D1: Developer and DEMO plan keys are refused in every mode (same rule as SchoolDiggerBatch D4). */
export function isRefusedPlan(planName: string | null | undefined): boolean {
  const n = (planName ?? "").toLowerCase();
  return n.includes("developer") || n.includes("demo");
}

export function coverage(tier: PlanTier): PlanCoverage | undefined {
  return tier === "Other" ? undefined : PLAN_TABLE[tier];
}

export type SectionKey = "testScores" | "rankHistory" | "demographics" | "finance" | "outcomes";

const SECTION_LABEL: Record<SectionKey, string> = {
  testScores: "Test scores",
  rankHistory: "Rank history",
  demographics: "Yearly enrollment and demographics",
  finance: "Finance (spending per student)",
  outcomes: "Graduation, dropout and chronic absenteeism rates",
};

function yearsText(y: number): string {
  return y >= ALL ? "every available year" : `${y} year${y === 1 ? "" : "s"}`;
}

/** Plan-neutral description of which higher plans have more, e.g. "Pro includes 4 years, Enterprise 10." */
function whoHas(section: SectionKey, tier: "Basic" | "Pro"): string {
  const p = PLAN_TABLE.Pro, e = PLAN_TABLE.Enterprise;
  const years = (pro: number, ent: number) =>
    tier === "Basic" ? `Pro includes ${pro} years, Enterprise ${ent >= ALL ? "every available year" : ent}.` : `Enterprise includes ${yearsText(ent)}.`;
  switch (section) {
    case "testScores":
      return years(p.testScoreYears, e.testScoreYears);
    case "rankHistory":
      return years(p.rankHistoryYears, e.rankHistoryYears);
    case "outcomes":
      if (tier === "Basic") return "Pro includes the latest year, Enterprise every available year.";
      return `Enterprise includes ${yearsText(e.outcomeYears)}.`;
    case "demographics":
    case "finance":
      if (tier === "Basic" && section !== "demographics") return "Pro and Enterprise include them.";
      return years(p.metricYears, e.metricYears);
  }
}

export interface NoticeContext {
  tier: PlanTier;
  mode: SessionMode;
}

/** Adds the plans link for direct-key sessions only (R4). */
export function withPlansLink(text: string, mode: SessionMode, plansUrl: string): string {
  return mode === "header" ? `${text} Plans: ${plansUrl}` : text;
}

/** Years the plan allows for a section (Infinity when the tier is unknown: let the API decide). */
export function planYears(tier: PlanTier, section: SectionKey): number {
  const c = coverage(tier);
  if (!c) return Infinity;
  switch (section) {
    case "testScores":
      return c.testScoreYears;
    case "rankHistory":
      return c.rankHistoryYears;
    case "demographics":
      return c.metricYears;
    case "finance":
      return c.finance ? c.metricYears : 0;
    case "outcomes":
      return c.outcomeYears;
  }
}

/**
 * Notice for a requested section the plan does not include, or includes with fewer years than asked.
 * Returns undefined when the plan covers the request (or the tier is unknown).
 */
export function sectionNotice(section: SectionKey, requestedYears: number, ctx: NoticeContext): string | undefined {
  if (ctx.tier !== "Basic" && ctx.tier !== "Pro") return undefined;
  const allowed = planYears(ctx.tier, section);
  const label = SECTION_LABEL[section];
  if (allowed === 0) return `${label} are not included in the ${ctx.tier} plan; ${whoHas(section, ctx.tier)}`;
  if (requestedYears > allowed) return `${label}: the ${ctx.tier} plan includes ${yearsText(allowed)}; ${whoHas(section, ctx.tier)}`;
  return undefined;
}

/** Text for a section that the plan includes but the record has no data for (R4: never a plan limit). */
export function notReported(section: SectionKey, what: "school" | "district"): string {
  return `${SECTION_LABEL[section]}: not reported for this ${what}.`;
}
