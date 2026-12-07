import { describe, expect, it } from "vitest";
import { MAX_RESULT_BYTES, byteSize, capResult } from "../src/core/shape.js";
import { TOOLS, runTool } from "../src/core/tools.js";
import { ctxFor, fixture } from "./helpers.js";

/** An Enterprise district with test scores in every year 2005-2026 (the real record is 235 KB). */
function bigDistrict() {
  const f = fixture("enterprise", "district");
  const latestRows = f.body.testScores.filter((t: any) => t.year === 2026);
  const rows: any[] = [];
  for (let y = 2026; y >= 2005; y--) for (const r of latestRows) rows.push({ ...structuredClone(r), year: y });
  f.body.testScores = rows;
  return f.body;
}

const getDistrict = TOOLS.find((t) => t.name === "get_district")!;

describe("25 KB cap (R3)", () => {
  it("cuts the oldest years first and says what was cut", async () => {
    const body = bigDistrict();
    expect(byteSize(JSON.stringify(body))).toBeGreaterThan(100_000);
    const { ctx } = ctxFor("enterprise", "header", () => new Response(JSON.stringify(body)));
    const res = await runTool(getDistrict, getDistrict.inputSchema.parse({ id: "5307920", include: ["testScores", "rankHistory", "finance"], years: 10 }), ctx);
    const text = res.content[0]!.text;
    expect(byteSize(text)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    const j = JSON.parse(text);
    const years = [...new Set(j.sections.testScores.map((t: any) => t.year))] as number[];
    expect(Math.max(...years)).toBe(2026); // the latest year is kept
    expect(Math.min(...years)).toBeGreaterThan(2017); // older years were cut
    expect(j.truncated).toMatch(/testScores: dropped years 2017-/);
    expect(j.truncated).not.toMatch(/rankHistory|finance/); // small sections keep their years
    expect(j.sections.rankHistory.length).toBeGreaterThan(1);
    expect(Object.keys(j).slice(-2)).toEqual(["source", "dataYear"]);
  });

  it("cuts rows when one year alone is too big", () => {
    const rows = Array.from({ length: 2000 }, (_, i) => ({ year: 2026, subject: "Math", grade: String(i), school: { percentMetStandard: 50 } }));
    const text = capResult({ district: { id: "1" }, sections: { testScores: rows }, source: "SchoolDigger.com", dataYear: 2026 });
    expect(byteSize(text)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    const j = JSON.parse(text);
    expect(j.sections.testScores.length).toBeLessThan(2000);
    expect(j.truncated).toMatch(/testScores: showing \d+ of 2000 rows/);
  });

  it("leaves results under the cap untouched", () => {
    const r = { a: 1, source: "SchoolDigger.com", dataYear: 2026 };
    expect(capResult(r)).toBe(JSON.stringify(r));
  });
});
