/**
 * Tests for the BAT-INSERVICE rule in dpp-validate (open package mirror of the
 * platform rule). Covers the same cases as the platform's
 * tests/compliance/battery-inservice.test.ts, scoped to the rule behaviour.
 *
 * The `temporal: true` gate + BAT-INSERVICE warning are the mirrored
 * behaviours this test locks in.
 */

import { describe, it, expect } from "vitest";
import type { Passport, PassportField, Template, TemplateField } from "@tracepass/dpp-types";
import { ruleById } from "./helpers.js";

// ── Helpers ────────────────────────────────────────────────────────────────

function field(value: unknown, status: "approved" | "pending_review" = "approved"): PassportField {
  return { value, status, source: "manual" };
}

function makePassport(category: string, overrides: Partial<Passport> = {}): Passport {
  return {
    status: "published",
    fields: {
      batteryCategory: field(category),
    },
    ...overrides,
  } as unknown as Passport;
}

function makeTemplate(): Template {
  return {
    category: "battery",
    fields: [
      { key: "batteryCategory", label: { en: "Battery Category" } },
      {
        key: "numberOfFullEquivalentChargingCycles",
        label: { en: "Full Equivalent Charging Cycles" },
      },
      { key: "numberOfChargingEvents", label: { en: "Charging Events" } },
      { key: "negativeEvents", label: { en: "Negative Events" } },
      { key: "temperatureConditionsHistorical", label: { en: "Temperature History" } },
      { key: "stateOfChargeHistogram", label: { en: "State of Charge History" } },
      { key: "numberOfDischargingCycles", label: { en: "Charging and Discharging Cycles" } },
      { key: "currentStateOfCharge", label: { en: "State of Charge" } },
    ] as unknown as TemplateField[],
  } as unknown as Template;
}

const BAT_INSERVICE = ruleById("battery", "BAT-INSERVICE");

/** Findings for an all-empty in-service battery: seven 4(d) keys, the two cycle counts named once. */
const EXPECTED_EMPTY = 6;

// ── Registration ──────────────────────────────────────────────────────────

describe("BAT-INSERVICE registration", () => {
  it("is registered in battery CONDITIONAL_RULES", () => {
    expect(ruleById("battery", "BAT-INSERVICE").id).toBe("BAT-INSERVICE");
  });
});

// ── Pre-service (no findings) ──────────────────────────────────────────────

describe("BAT-INSERVICE — pre-service: no findings", () => {
  it("returns no findings when dynamicDataAsOf is null (EV)", () => {
    const passport = makePassport("EV", { dynamicDataAsOf: null });
    expect(BAT_INSERVICE.run(passport, makeTemplate())).toHaveLength(0);
  });

  it("returns no findings when dynamicDataAsOf is undefined (LMT)", () => {
    const passport = makePassport("LMT");
    expect(BAT_INSERVICE.run(passport, makeTemplate())).toHaveLength(0);
  });

  it("returns no findings when dateOfServiceEntry is empty string (industrial)", () => {
    const passport = makePassport("industrial_gt_2kwh", {
      fields: {
        batteryCategory: field("industrial_gt_2kwh"),
        dateOfServiceEntry: field(""),
      },
    });
    expect(BAT_INSERVICE.run(passport, makeTemplate())).toHaveLength(0);
  });
});

// ── In-service via dynamicDataAsOf ────────────────────────────────────────

describe("BAT-INSERVICE — in-service via dynamicDataAsOf", () => {
  it("warns on every empty 4(d) datum for EV", () => {
    const passport = makePassport("EV", { dynamicDataAsOf: new Date() });
    const findings = BAT_INSERVICE.run(passport, makeTemplate());
    expect(findings.length).toBe(EXPECTED_EMPTY);
    findings.forEach((f) => {
      expect(f.severity).toBe("warning");
      expect(f.ruleId).toBe("BAT-INSERVICE");
      expect(f.article).toBe("Annex XIII 4(d)");
    });
  });

  it("warns for LMT", () => {
    const passport = makePassport("LMT", { dynamicDataAsOf: new Date() });
    const findings = BAT_INSERVICE.run(passport, makeTemplate());
    expect(findings.length).toBe(EXPECTED_EMPTY);
  });

  it("warns for industrial_gt_2kwh", () => {
    const passport = makePassport("industrial_gt_2kwh", { dynamicDataAsOf: new Date() });
    const findings = BAT_INSERVICE.run(passport, makeTemplate());
    expect(findings.length).toBe(EXPECTED_EMPTY);
  });

  it("no finding for a 4(d) field that is already filled", () => {
    const passport = makePassport("EV", {
      dynamicDataAsOf: new Date(),
      fields: {
        batteryCategory: field("EV"),
        numberOfChargingEvents: field(500),
        numberOfFullEquivalentChargingCycles: field(300),
        negativeEvents: field([]),
        temperatureConditionsHistorical: field([]),
        stateOfChargeHistogram: field([]),
        currentStateOfCharge: field(85),
      },
    });
    expect(BAT_INSERVICE.run(passport, makeTemplate())).toHaveLength(0);
  });

  it("the plain cycle count alone satisfies the cycle-count group", () => {
    const passport = makePassport("EV", {
      dynamicDataAsOf: new Date(),
      fields: { batteryCategory: field("EV"), numberOfDischargingCycles: field(874) },
    });
    const targets = BAT_INSERVICE.run(passport, makeTemplate()).map((f) => f.target);
    expect(targets).not.toContain("numberOfDischargingCycles");
    expect(targets).not.toContain("numberOfFullEquivalentChargingCycles");
    expect(targets).toHaveLength(EXPECTED_EMPTY - 1);
  });

  it("an empty cycle-count group is named once, by the plain count", () => {
    const passport = makePassport("EV", { dynamicDataAsOf: new Date() });
    const targets = BAT_INSERVICE.run(passport, makeTemplate()).map((f) => f.target);
    expect(targets.filter((t) => t === "numberOfDischargingCycles")).toHaveLength(1);
    expect(targets).not.toContain("numberOfFullEquivalentChargingCycles");
  });
});

// ── In-service via dateOfServiceEntry ────────────────────────────────────

describe("BAT-INSERVICE — in-service via dateOfServiceEntry", () => {
  it("warns when dateOfServiceEntry has a value (LMT)", () => {
    const passport = makePassport("LMT", {
      fields: {
        batteryCategory: field("LMT"),
        dateOfServiceEntry: field("2026-01-15"),
      },
    });
    const findings = BAT_INSERVICE.run(passport, makeTemplate());
    expect(findings.length).toBe(EXPECTED_EMPTY);
    findings.forEach((f) => {
      expect(f.severity).toBe("warning");
    });
  });
});

// ── Out-of-scope categories (no findings) ────────────────────────────────

describe("BAT-INSERVICE — out-of-scope categories", () => {
  it("no findings for portable", () => {
    const passport = makePassport("portable", { dynamicDataAsOf: new Date() });
    expect(BAT_INSERVICE.run(passport, makeTemplate())).toHaveLength(0);
  });

  it("no findings for SLI", () => {
    const passport = makePassport("SLI", { dynamicDataAsOf: new Date() });
    expect(BAT_INSERVICE.run(passport, makeTemplate())).toHaveLength(0);
  });

  it("no findings for industrial_lte_2kwh", () => {
    const passport = makePassport("industrial_lte_2kwh", { dynamicDataAsOf: new Date() });
    expect(BAT_INSERVICE.run(passport, makeTemplate())).toHaveLength(0);
  });

  it("no findings when category is absent (safety)", () => {
    const passport = {
      status: "published",
      fields: {},
      dynamicDataAsOf: new Date(),
    } as unknown as Passport;
    expect(BAT_INSERVICE.run(passport, makeTemplate())).toHaveLength(0);
  });
});
