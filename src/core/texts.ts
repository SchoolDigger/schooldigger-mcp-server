/**
 * Fixed texts: the MCP server instructions (R3) and the about_data topics (R2).
 * about_data is based on schooldigger.com's ranking methodology page
 * (aboutrankingmethodology.aspx) and the developer portal's Data Quality and Suppression page.
 */
import { PLAN_TABLE, withPlansLink, type SessionMode } from "./plans.js";
import { PLANS_URL } from "./version.js";

export const SERVER_INSTRUCTIONS = `SchoolDigger data on U.S. K-12 public and private schools and districts: rankings, state test scores, enrollment and demographics, finance, outcomes, reviews and vaccination rates. Each call is billed to the user's own SchoolDigger API key.

When you answer with this data:
- Cite SchoolDigger and link the school's or district's schoolDiggerUrl whenever you name a school or district.
- Say that SchoolDigger ranks come from state test scores only (each school's Average Standard Score); they do not measure anything else about a school.
- Show ranges as ranges (for example "less than 10%" or "10-15%"), never as exact numbers. A value with status "suppressed" was withheld by the state: say so, don't guess it.
- Never compare proficiency rates across states: each state has its own tests and standards. Ranks and test scores compare schools within one state.
- Mention the data year.

Start with search_schools or search_districts to find IDs, then get_school or get_district with only the sections you need (include, years, subject, grade). about_data explains rankings, test scores, suppressed values and plan coverage without an API call. Results carry "notices" when the user's plan doesn't include something they asked for, and "truncated" when a result was cut to fit.`;

export type AboutTopic = "rankings" | "testScores" | "suppression" | "coverage";

const RANKINGS = `How SchoolDigger ranks schools
- SchoolDigger ranks schools by each school's Average Standard Score. The school with the highest Average Standard Score is ranked #1 in its state, separately for elementary, middle and high schools.
- Ranks use state test scores only: proficiency rates (percent meeting standard) on the state's tests. Nothing else (enrollment, demographics, spending, reviews) goes into a rank.
- Why standard scores: proficiency rates from different grades and tests can't be compared directly (a harder 4th grade test gives lower rates than an easier 5th grade test). So each of a school's test results (e.g. grade 4 math) is turned into a Z-score: how many standard deviations it is above or below the state mean for that same test and grade. The Z-score is mapped onto the standard normal distribution to give a Standard Score (a percentile-like number from 0 to 100). The school's Average Standard Score is the average of its Standard Scores across all its tests and grades.
- Worked example: a school at 81.5% proficient in grade 4 math, where the state mean is 59.96 and the standard deviation 18.02, has a Z-score of 1.195 and a Standard Score of 87.12. Averaging every test gives the school's Average Standard Score, e.g. 79.58.
- Stars and the statewide percentile summarize where the rank falls in the state list: the top 10% get 5 stars, 70-90% 4 stars, 50-70% 3, 30-50% 2, 10-30% 1, and the bottom 10% 0 stars.
- Districts: a district's Rank Score is the average rank percentile of its ranked schools, and districts are sorted by it. A district with 9 or fewer schools needs at least 50% of them ranked (30% for 10 or more schools) to be ranked.
- Private schools are not ranked: they usually don't take state tests.
- Where a state reported a range instead of an exact value, the ranking uses the midpoint of the range; a school whose results for a test were entirely suppressed is not ranked on that test.
- Ranks compare schools within one state only. Don't compare ranks or scores across states.
- Full methodology: https://www.schooldigger.com/aboutrankingmethodology.aspx and https://www.schooldigger.com/aboutranking.aspx`;

const TEST_SCORES = `Test scores
- Each row is one state test (test name, subject, grade, year) with the school's value beside the district's and the state's.
- percentMetStandard is the percent of tested students who met the state's proficiency standard. percentTier1-5 are the shares in each performance level; tierLabels names the levels as the state does (e.g. "Below Basic", "Proficient"). studentsTested and studentsEligible are counts; meanScaledScore is the average scale score where the state reports it.
- year is the spring of the school year (2026 = the 2025-26 school year).
- States set their own tests and cut scores, and change them over time. Compare schools within one state and one test; don't compare proficiency rates across states, and be careful comparing years across a change of test.
- Values may be exact numbers or objects with a status (range, suppressed, derived, legacyImputed): see about_data topic "suppression".
- get_school and get_district return the latest year by default; use years (up to 10), subject and grade to ask for more or less.`;

const SUPPRESSION = `Ranges, suppressed and derived values
States withhold or round some test results to protect student privacy (small groups of students). SchoolDigger stores exactly what the state published, available for 2026 and later test-score data as each state's results are loaded. In test scores, each percent (percentMetStandard, percentTier1-5) is either a plain number or an object:
- a plain number: the state reported an exact value.
- {"status":"range","low":L,"high":H}: the state published only a range, in percent. low 0 means "less than H"; high 100 means "at least L". Show it as a range: <10%, >=95%, or 10-15%. Never present it as an exact number.
- {"status":"suppressed"}: the state withheld the value. Show a dash and say the state suppressed it to protect student privacy. Don't estimate it.
- {"status":"legacyImputed","value":V,"low":L,"high":H}: an older SchoolDigger stand-in (before 2018) for a value the state published as a range. Show it from the bounds (e.g. <5%), not from the stand-in value.
- {"status":"derived","value":V} (or low/high): computed by SchoolDigger from the other levels the state did report (e.g. the remaining tier when the others are exact). A derived exact value can be shown as a normal value.
- absent: nothing was reported for that metric.
A score object holding only status objects is still a real record: students were tested and the results were withheld.
Low income: lowIncome.type FRL (free/reduced lunch eligible) and DC (directly certified for free meals) are different measures; don't rank or compare one against the other. CEP means every student gets free meals (no percent).
Vaccination: figures are as each state health or education department publishes them; value.status is exact, range, suppressed, redactedCount, countOnly or invalid. Compare only within one state and one measure.
Details: https://developer.schooldigger.com/data-quality-and-suppression-schooldigger-api`;

function coverageText(mode: SessionMode): string {
  const b = PLAN_TABLE.Basic, p = PLAN_TABLE.Pro, e = PLAN_TABLE.Enterprise;
  const text = `Coverage and plans
- SchoolDigger covers U.S. public, charter and private K-12 schools and districts (about 130,000 schools and 18,500 districts), with data from state education departments, the U.S. Department of Education (NCES) and state health departments (vaccination rates, 28 states).
- What each API plan includes:
  - Basic: school and district directory data, rankings (${b.rankHistoryYears} years of rank history), ${b.metricYears} year of enrollment and demographics, reviews and vaccination. No test scores, finance or outcomes; no location (address or latitude/longitude) search and no district-by-address lookup.
  - Pro: adds ${p.testScoreYears} years of test scores and rank history, ${p.metricYears} years of enrollment and demographics, finance (spending per student), the latest year of graduation, dropout and chronic absenteeism rates, and location search. No district-by-address lookup.
  - Enterprise: everything, including ${e.testScoreYears} years of test scores, full rank history, test-score performance tiers and district-by-address (attendance boundary) lookup.
- A section that is empty on a plan that includes it means the school or state didn't report it (for example, elementary schools have no graduation rate). Plan limits are reported in "notices".
- Developer (free) keys can't be used with this server.`;
  return withPlansLink(text, mode, PLANS_URL);
}

export function aboutData(topic: AboutTopic, mode: SessionMode): string {
  switch (topic) {
    case "rankings":
      return RANKINGS;
    case "testScores":
      return TEST_SCORES;
    case "suppression":
      return SUPPRESSION;
    case "coverage":
      return coverageText(mode);
  }
}
