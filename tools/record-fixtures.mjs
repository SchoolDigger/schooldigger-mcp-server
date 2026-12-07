// Records API fixtures for the unit tests, with keys stripped and large records trimmed.
//
//   (set SCHOOLDIGGER_APP_ID and SCHOOLDIGGER_APP_KEY for the plan first)  node tools/record-fixtures.mjs pro
//   Re-trim earlier raw recordings without calling the API:  node tools/record-fixtures.mjs pro --from <dir>
//
// Spends 8 API calls per plan. Never run it with a Developer key (20 calls a day; the server refuses
// Developer keys before any API call, so no Developer API fixture is needed).
// Keys come from SCHOOLDIGGER_APP_ID / SCHOOLDIGGER_APP_KEY and are never written.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const [, , planArg, fromFlag, fromDir] = process.argv;
const plan = (planArg ?? "").toLowerCase();
if (!["basic", "pro", "enterprise"].includes(plan)) throw new Error("plan: basic | pro | enterprise");
const out = new URL(`../test/fixtures/api/${plan}/`, import.meta.url);
mkdirSync(out, { recursive: true });

const ADDRESS = "17401 Ballinger Way NE Lake Forest Park WA 98155";
const CALLS = {
  school: "/schools/530792001309?includeRanges=true",
  district: "/districts/5307920?includeRanges=true",
  searchSchools: "/schools?st=WA&city=Shoreline&perPage=10",
  searchDistricts: "/districts?st=WA&q=Shoreline&perPage=10",
  rankSchools: "/rankings/schools/WA?level=Elementary&perPage=10",
  rankDistricts: "/rankings/districts/WA?perPage=10",
  near: `/schools?nearAddress=${encodeURIComponent(ADDRESS)}&distanceMiles=2&perPage=10`,
  boundary: `/districts?boundaryAddress=${encodeURIComponent(ADDRESS)}&isInBoundaryOnly=true`,
};

const years = (rows) => [...new Set(rows.map((r) => r.year))].sort((a, b) => b - a);
function keepYears(rows, n, plusOldest = false) {
  if (!Array.isArray(rows)) return rows;
  const ys = years(rows);
  const keep = new Set(ys.slice(0, n));
  if (plusOldest && ys.length) keep.add(ys[ys.length - 1]);
  return rows.filter((r) => keep.has(r.year));
}

function trim(name, body) {
  if (!body || typeof body !== "object") return body;
  const b = structuredClone(body);
  for (const list of ["schoolList", "districtList"]) if (Array.isArray(b[list])) b[list] = b[list].slice(0, 3);
  if (name === "school" || name === "district") {
    b.testScores = Array.isArray(b.testScores) ? keepYears(b.testScores, 2, true) : b.testScores;
    for (const k of ["schoolYearlyDetails", "districtYearlyDetails"]) if (Array.isArray(b[k])) b[k] = keepYears(b[k], 4, true);
    if (b.vaccination?.figures) b.vaccination.figures = b.vaccination.figures.slice(0, 4);
    if (b.boundary?.polylineCollection) b.boundary = { polylineCollection: [{ polylineOverlayEncodedPoints: "TRIMMED" }] };
  }
  return b;
}

for (const [name, path] of Object.entries(CALLS)) {
  let rec;
  if (fromFlag === "--from") {
    rec = JSON.parse(readFileSync(`${fromDir}/${plan[0].toUpperCase() + plan.slice(1)}-${name}.json`, "utf8"));
  } else {
    const id = process.env.SCHOOLDIGGER_APP_ID, key = process.env.SCHOOLDIGGER_APP_KEY;
    if (!id || !key) throw new Error("Load a key with Use-SDApiKey.ps1 first.");
    const sep = path.includes("?") ? "&" : "?";
    const r = await fetch(`https://api.schooldigger.com/v3.1${path}${sep}appID=${id}&appKey=${key}`, {
      headers: { "User-Agent": "schooldigger-mcp/fixture-recorder" },
    });
    let text = (await r.text()).split(id).join("APPID").split(key).join("APPKEY");
    const headers = {};
    for (const [k, v] of r.headers) if (/rate-limit|content-type/i.test(k)) headers[k] = v;
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    rec = { status: r.status, headers, body };
  }
  rec.headers = Object.fromEntries(Object.entries(rec.headers).filter(([k]) => /rate-limit|content-type/i.test(k)));
  rec.body = trim(name, rec.body);
  const text = JSON.stringify(rec, null, 1);
  if (process.env.SCHOOLDIGGER_APP_KEY && text.includes(process.env.SCHOOLDIGGER_APP_KEY)) throw new Error("key leaked into fixture");
  writeFileSync(new URL(`${name}.json`, out), text + "\n");
  console.log(plan, name, rec.status, text.length);
}
