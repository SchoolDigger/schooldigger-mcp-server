import { describe, expect, it } from "vitest";
import { isRefusedPlan, planTier, sectionNotice, withPlansLink } from "../src/core/plans.js";

describe("plan table", () => {
  it("maps 3scale plan names to tiers", () => {
    expect(planTier("Basic (custom)")).toBe("Basic");
    expect(planTier("Pro 2.0")).toBe("Pro");
    expect(planTier("Enterprise 2.0 (custom)")).toBe("Enterprise");
    expect(planTier("Autocomplete Pro")).toBe("Other");
    expect(planTier("Something new")).toBe("Other");
    expect(planTier(undefined)).toBe("Other");
  });

  it("refuses Developer and DEMO plans (D1)", () => {
    expect(isRefusedPlan("Developer")).toBe(true);
    expect(isRefusedPlan("DEMO Enterprise")).toBe(true);
    expect(isRefusedPlan("Pro 2.0")).toBe(false);
  });

  it("gives the spec's Basic test-score notice", () => {
    expect(sectionNotice("testScores", 1, { tier: "Basic", mode: "oauth" })).toBe(
      "Test scores are not included in the Basic plan; Pro includes 4 years, Enterprise 10.",
    );
  });

  it("notices fewer years than asked, never on Enterprise or unknown plans", () => {
    expect(sectionNotice("testScores", 6, { tier: "Pro", mode: "header" })).toMatch(/Pro plan includes 4 years/);
    expect(sectionNotice("testScores", 4, { tier: "Pro", mode: "header" })).toBeUndefined();
    expect(sectionNotice("rankHistory", 3, { tier: "Basic", mode: "header" })).toMatch(/Basic plan includes 2 years/);
    expect(sectionNotice("finance", 3, { tier: "Basic", mode: "header" })).toMatch(/not included in the Basic plan/);
    expect(sectionNotice("testScores", 10, { tier: "Enterprise", mode: "header" })).toBeUndefined();
    expect(sectionNotice("testScores", 10, { tier: "Other", mode: "header" })).toBeUndefined();
  });

  it("adds the plans link only in direct-key sessions (R4)", () => {
    expect(withPlansLink("x.", "header", "https://p")).toBe("x. Plans: https://p");
    expect(withPlansLink("x.", "oauth", "https://p")).toBe("x.");
  });
});
