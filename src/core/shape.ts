/**
 * Response shaping (R3): compact JSON, SchoolDigger links on every school and district,
 * a source line, and a hard 25 KB cap that cuts the oldest years first.
 * Field names read here are the API v3.1 contract (SchoolDigger's API contract).
 */

/** R3: a tool result is never over 25 KB. Measured as UTF-8 bytes of the text sent. */
export const MAX_RESULT_BYTES = 25_000;

type Json = unknown;
type Rec = Record<string, any>;

const encoder = new TextEncoder();
export const byteSize = (text: string): number => encoder.encode(text).length;

/** Drops null / undefined / "" values and empty objects, recursively. Keeps 0 and false. */
export function compact<T>(v: T): T {
  if (Array.isArray(v)) return v.map((x) => compact(x)).filter((x) => x !== undefined) as T;
  if (v && typeof v === "object") {
    const out: Rec = {};
    for (const [k, x] of Object.entries(v as Rec)) {
      if (x === null || x === undefined || x === "") continue;
      const c = compact(x);
      if (c && typeof c === "object" && !Array.isArray(c) && Object.keys(c).length === 0) continue;
      out[k] = c;
    }
    return out as T;
  }
  return v;
}

export function grades(low?: string | null, high?: string | null): string | undefined {
  if (!low && !high) return undefined;
  if (low === high || !high) return low ?? undefined;
  if (!low) return high;
  return `${low}-${high}`;
}

export function oneLineAddress(a?: Rec | null): string | undefined {
  if (!a) return undefined;
  const zip = a.zip ? `${a.zip}${a.zip4 ? "-" + a.zip4 : ""}` : "";
  const cityLine = [a.city, [a.state, zip].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  return [a.street, cityLine].filter(Boolean).join(", ") || undefined;
}

const byYearDesc = (a: Rec, b: Rec) => (Number(b?.year) || 0) - (Number(a?.year) || 0);

export function latest<T extends Rec>(arr?: T[] | null): T | undefined {
  if (!Array.isArray(arr) || arr.length === 0) return undefined;
  return [...arr].sort(byYearDesc)[0];
}

/** Keeps the entries from the latest `n` distinct years, newest first. */
export function latestYears<T extends Rec>(arr: T[] | null | undefined, n: number): T[] {
  if (!Array.isArray(arr)) return [];
  const years = [...new Set(arr.map((x) => Number(x.year)))].sort((a, b) => b - a).slice(0, n);
  return arr.filter((x) => years.includes(Number(x.year))).sort(byYearDesc);
}

export function distinctYears(arr: Rec[] | null | undefined): number {
  return Array.isArray(arr) ? new Set(arr.map((x) => x.year)).size : 0;
}

export function schoolRank(r?: Rec | null) {
  if (!r) return undefined;
  return {
    year: r.year,
    rank: r.rank,
    of: r.rankOf,
    stars: r.rankStars,
    statewidePercentile: r.rankStatewidePercentage,
    averageStandardScore: r.averageStandardScore,
    level: r.rankLevel,
  };
}

export function districtRank(r?: Rec | null) {
  if (!r) return undefined;
  return {
    year: r.year,
    rank: r.rank,
    of: r.rankOf,
    stars: r.rankStars,
    statewidePercentile: r.rankStatewidePercentage,
    score: r.rankScore,
  };
}

const yes = (v: unknown) => v === true || (typeof v === "string" && v.toLowerCase() === "yes");

/** One school from /schools, /rankings/schools (summary records: `url` is the SchoolDigger page). */
export function schoolSummary(s: Rec) {
  const enr = latest(s.schoolYearlyDetails);
  return compact({
    id: s.schoolid,
    name: s.schoolName,
    level: s.schoolLevel,
    grades: grades(s.lowGrade, s.highGrade),
    address: oneLineAddress(s.address),
    district: s.district ? { id: s.district.districtID, name: s.district.districtName } : undefined,
    distanceMiles: s.distance,
    rank: schoolRank(latest(s.rankHistory)),
    enrollment: enr ? { year: enr.year, students: enr.numberOfStudents } : undefined,
    isPrivate: s.isPrivate || undefined,
    schoolDiggerUrl: s.url ?? s.urlSchoolDigger,
  });
}

/** Latest yearly row of a school: enrollment and demographics. */
function schoolDemographics(d?: Rec) {
  if (!d) return undefined;
  return {
    year: d.year,
    students: d.numberOfStudents,
    teachersFullTime: d.teachersFulltime,
    pupilTeacherRatio: d.pupilTeacherRatio,
    percentFreeReducedLunch: d.percentFreeDiscLunch,
    freeReducedLunch: d.freeReducedLunch,
    directCertification: d.directCertification,
    percentByRace: {
      africanAmerican: d.percentofAfricanAmericanStudents,
      asian: d.percentofAsianStudents,
      hispanic: d.percentofHispanicStudents,
      americanIndian: d.percentofIndianStudents,
      pacificIslander: d.percentofPacificIslanderStudents,
      white: d.percentofWhiteStudents,
      twoOrMore: d.percentofTwoOrMoreRaceStudents,
      unspecified: d.percentofUnspecifiedRaceStudents,
    },
  };
}

/** Full school record (/schools/{id}): `url` is the school's own website, `urlSchoolDigger` our page. */
export function schoolOverview(s: Rec) {
  return compact({
    id: s.schoolid,
    name: s.schoolName,
    level: s.schoolLevel,
    grades: grades(s.lowGrade, s.highGrade),
    address: oneLineAddress(s.address),
    phone: s.phone,
    website: s.url,
    locale: s.locale,
    flags: {
      charter: yes(s.isCharterSchool),
      magnet: yes(s.isMagnetSchool),
      virtual: yes(s.isVirtualSchool),
      titleI: yes(s.isTitleISchool),
      titleISchoolwide: yes(s.isTitleISchoolwideSchool),
      private: s.isPrivate === true,
    },
    district: s.district ? { id: s.district.districtID, name: s.district.districtName, schoolDiggerUrl: s.district.url } : undefined,
    county: s.county?.countyName,
    rank: schoolRank(latest(s.rankHistory)),
    rankMovement: s.rankMovement,
    latestDemographics: schoolDemographics(latest(s.schoolYearlyDetails)),
    lowIncome: s.lowIncome,
    schoolDiggerUrl: s.urlSchoolDigger ?? s.url,
  });
}

export function schoolYearly(rows: Rec[]) {
  return rows.map((d) => schoolDemographics(d));
}

/** One district from /districts or /rankings/districts (`url` is the SchoolDigger page). */
export function districtSummary(d: Rec) {
  const y = latest(d.districtYearlyDetails);
  return compact({
    id: d.districtID,
    name: d.districtName,
    grades: grades(d.lowGrade, d.highGrade),
    address: oneLineAddress(d.address),
    county: d.county?.countyName,
    distanceMiles: d.distance,
    containsAddress: d.locationIsWithinBoundary,
    schools: {
      total: d.numberTotalSchools,
      primary: d.numberPrimarySchools,
      middle: d.numberMiddleSchools,
      high: d.numberHighSchools,
      alternative: d.numberAlternativeSchools,
    },
    enrollment: y ? { year: y.year, students: y.numberOfStudents } : undefined,
    rank: districtRank(latest(d.rankHistory)),
    schoolDiggerUrl: d.url,
  });
}

function districtStaff(d?: Rec) {
  if (!d) return undefined;
  return {
    year: d.year,
    students: d.numberOfStudents,
    specialEdStudents: d.numberOfSpecialEdStudents,
    englishLearners: d.numberOfEnglishLanguageLearnerStudents,
    teachers: d.numberOfTeachers,
    aides: d.numberOfAids,
    guidanceCounselors: d.numberOfGuidanceTotal || (d.numberOfGuidanceElem ?? 0) + (d.numberOfGuidanceSecondary ?? 0) || undefined,
    librarians: d.numberOfLibrarians,
    districtAdministrators: d.numberOfLEAAdministrators,
    schoolAdministrators: d.numberOfSchoolAdministrators,
  };
}

/** Full district record (/districts/{id}). The boundary polyline is never returned (R2). */
export function districtOverview(d: Rec) {
  const { boundary: _boundary, ...rest } = d;
  return compact({ ...districtSummary(rest), phone: d.phone, latestStaffing: districtStaff(latest(d.districtYearlyDetails)) });
}

export function districtYearly(rows: Rec[]) {
  return rows.map((d) => districtStaff(d));
}

/** Test score rows keep the API's school, district and state values, including range/suppressed status objects (R3). */
export function testScoreRow(t: Rec) {
  const tiers: Rec = {};
  for (const k of ["tier1", "tier2", "tier3", "tier4", "tier5"]) if (t[k]) tiers[k] = t[k];
  return compact({
    year: t.year,
    test: t.test,
    subject: t.subject,
    grade: t.grade,
    school: t.schoolTestScore,
    district: t.districtTestScore,
    state: t.stateTestScore,
    tierLabels: Object.keys(tiers).length ? tiers : undefined,
  });
}

export function filterTestScores(rows: Rec[], subject?: string, grade?: string): Rec[] {
  const s = subject?.trim().toLowerCase();
  const g = grade?.trim().toLowerCase().replace(/^grade\s*/, "");
  return rows.filter(
    (t) =>
      (!s || String(t.subject ?? "").toLowerCase().includes(s) || String(t.test ?? "").toLowerCase().includes(s)) &&
      (!g || String(t.grade ?? "").toLowerCase() === g),
  );
}

/** A vaccination value: the bare percent when exact, else the API's object (range, suppressed, ...). */
function vaxValue(v?: Rec | null) {
  if (!v) return undefined;
  if (v.status === "exact" && typeof v.pct === "number") return v.pct;
  const { students: _s, studentsTotal: _t, ...rest } = v;
  return rest;
}

/**
 * Vaccination (API 3.1): source, headline, and the headline grade's latest-year figures for the
 * headline vaccine (usually "all required vaccines"), each as school / district / county / state percents.
 * Per-vaccine figures are left out to keep results small; the count is returned for a notice.
 */
export function vaccinationSection(v: Rec): { section: Rec; omitted: number } {
  const all: Rec[] = Array.isArray(v.figures) ? v.figures : [];
  const antigen = v.headline?.antigen?.code ?? "ALL";
  const kept = all.filter((f) => f.antigen === antigen);
  const figures = (kept.length ? kept : all).map((f) =>
    compact({
      year: f.year,
      grade: f.grade,
      antigen: f.antigen,
      status: f.status,
      school: vaxValue(f.school),
      schoolStudents: f.school?.students,
      schoolStudentsTotal: f.school?.studentsTotal,
      district: vaxValue(f.district),
      county: vaxValue(f.county),
      state: vaxValue(f.state),
      isDistrictFigure: f.isDistrictFigure,
      notes: f.notes,
    }),
  );
  return {
    section: compact({ source: v.source, headline: v.headline, figures, yearsAvailable: v.yearsAvailable, notes: v.notes, statuses: v.statuses }),
    omitted: kept.length ? all.length - kept.length : 0,
  };
}

/** Latest year found anywhere in a result (R3: every result ends with the data year). */
export function maxYear(v: Json): number | undefined {
  let best: number | undefined;
  const walk = (x: Json) => {
    if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === "object") {
      for (const [k, val] of Object.entries(x as Rec)) {
        if ((k === "year" || k === "rankYear") && typeof val === "number" && (best === undefined || val > best)) best = val;
        else if (typeof val === "object") walk(val);
      }
    }
  };
  walk(v);
  return best;
}

/** Adds notices (when any), then `source` and `dataYear` last. */
export function finish(body: Rec, notices: string[] = []): Rec {
  const out: Rec = { ...body };
  if (notices.length) out.notices = notices;
  out.source = "SchoolDigger.com";
  const y = maxYear(body);
  if (y !== undefined) out.dataYear = y;
  return out;
}

const serialize = (v: Json) => JSON.stringify(v);

/**
 * Enforces the 25 KB cap (R3). Trims arrays inside `result.sections` first:
 * 1. drop the oldest year of the largest year-keyed section that still has more than one year
 *    (so a big test-score history doesn't cost the small sections their years);
 * 2. then drop rows from the end of the largest section (keeping at least one);
 * 3. then drop the largest section.
 * Adds a `truncated` note saying what was cut. Returns the JSON text to send.
 */
export function capResult(result: Rec, limit = MAX_RESULT_BYTES): string {
  let text = serialize(result);
  if (byteSize(text) <= limit) return text;

  const r: Rec = structuredClone(result);
  const sections: Rec = r.sections ?? {};
  const droppedYears = new Map<string, number[]>();
  const droppedRows = new Map<string, { shown: number; of: number }>();
  const droppedSections: string[] = [];

  const yearArrays = () =>
    Object.entries(sections).flatMap(([name, v]) => {
      if (Array.isArray(v) && v.some((x) => typeof x?.year === "number")) return [{ name, arr: v as Rec[], holder: sections, key: name }];
      if (v && typeof v === "object" && Array.isArray(v.figures)) return [{ name: `${name}.figures`, arr: v.figures as Rec[], holder: v, key: "figures" }];
      return [];
    });

  const note = () => {
    const parts: string[] = [];
    for (const [name, ys] of droppedYears) {
      const s = [...ys].sort((a, b) => a - b);
      parts.push(`${name}: dropped ${s.length === 1 ? "year " + s[0] : `years ${s[0]}-${s[s.length - 1]}`}`);
    }
    for (const [name, x] of droppedRows) parts.push(`${name}: showing ${x.shown} of ${x.of} rows`);
    for (const name of droppedSections) parts.push(`${name}: left out`);
    r.truncated =
      `Cut to stay under ${Math.floor(limit / 1000)} KB, oldest years first. ${parts.join("; ")}. ` +
      "Ask for fewer sections or years, or filter test scores by subject or grade.";
    // Keep source/dataYear last.
    const { source, dataYear, ...rest } = r;
    for (const k of Object.keys(r)) delete r[k];
    Object.assign(r, rest, { source, dataYear });
  };

  const fits = () => {
    note();
    text = serialize(r);
    return byteSize(text) <= limit;
  };

  // 1. Oldest years first, from the largest section.
  for (;;) {
    const multi = yearArrays()
      .filter((a) => distinctYears(a.arr) > 1)
      .sort((a, b) => byteSize(serialize(b.arr)) - byteSize(serialize(a.arr)));
    const a = multi[0];
    if (!a) break;
    const oldest = Math.min(...a.arr.map((x) => Number(x.year)).filter((y) => !Number.isNaN(y)));
    a.holder[a.key] = a.arr.filter((x) => Number(x.year) !== oldest);
    droppedYears.set(a.name, [...(droppedYears.get(a.name) ?? []), oldest]);
    if (fits()) return text;
  }

  // 2. Rows from the largest array (one year left, or no years at all, e.g. reviews).
  for (;;) {
    const arrays = Object.entries(sections)
      .flatMap(([name, v]) =>
        Array.isArray(v) ? [{ name, holder: sections, key: name, arr: v as Rec[] }] :
        v && typeof v === "object" && Array.isArray(v.figures) ? [{ name: `${name}.figures`, holder: v, key: "figures", arr: v.figures as Rec[] }] : [],
      )
      .filter((a) => a.arr.length > 1)
      .sort((a, b) => byteSize(serialize(b.arr)) - byteSize(serialize(a.arr)));
    const big = arrays[0];
    if (!big) break;
    const of = droppedRows.get(big.name)?.of ?? big.arr.length;
    // Cut proportionally to the overflow, at least one row.
    const over = byteSize(text) - limit;
    const per = byteSize(serialize(big.arr)) / big.arr.length;
    const cut = Math.min(big.arr.length - 1, Math.max(1, Math.ceil(over / per)));
    big.holder[big.key] = big.arr.slice(0, big.arr.length - cut);
    droppedRows.set(big.name, { shown: big.arr.length - cut, of });
    if (fits()) return text;
  }

  // 3. Whole sections, largest first.
  for (const [name] of Object.entries(sections).sort((a, b) => byteSize(serialize(b[1])) - byteSize(serialize(a[1])))) {
    delete sections[name];
    droppedSections.push(name);
    if (fits()) return text;
  }
  // Nothing left to cut: the overview alone is far below the cap, so this is unreachable in practice.
  return text;
}
