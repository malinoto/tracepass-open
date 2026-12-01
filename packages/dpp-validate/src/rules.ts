/**
 * Per-category CONDITIONAL compliance rules.
 *
 * These encode the conditional obligations that are binding and in force.
 * Six categories carry them — battery, construction, electronics, furniture,
 * steel and toys — plus one cross-cutting rule (CC-1) that applies to every
 * category.
 * The remaining categories have no rule entry here, so the engine reports them
 * `static-only`: their template's required fields are the whole obligation.
 *
 * Rules live in TypeScript rather than a JSON DSL in the templates.
 * Regulatory logic stays in code, reviewed in pull requests, and is
 * deliberately not drift-able by editing a template. Each rule cites its
 * article so the verdict can show provenance.
 *
 * A rule returns findings. `unverifiable_conditional` (warning) is
 * emitted when a rule's TRIGGER field is absent — we never silently
 * skip a mandatory conditional, and never assert compliance on data we
 * couldn't read.
 *
 * Tier discipline: `critical` is reserved for binding, in-force obligations
 * traced to a primary source. A draft or not-yet-dated obligation is a
 * `warning`, never a blocker.
 */

import type { LocalizedString, Passport, Template } from "@tracepass/dpp-types";
import { isEuEeaCountry } from "./eu-countries.js";
import { fieldAt, optionalFieldValue } from "./vendor/field-emptiness.js";
import {
  ANNEX_XIII_4D_ALTERNATIVES,
  ANNEX_XIII_4D_KEYS,
  BATTERY_FIELD_GATES,
  categoryFieldApplicability,
} from "./vendor/battery-applicability.js";
import {
  COMPOSITION_FIELDS,
  SHARE_SUM_TOLERANCE,
  analyzeComposition,
} from "./vendor/composition-detail.js";
import { checkBatteryConsistency } from "./vendor/battery-consistency.js";
import type { ComplianceFinding } from "./types.js";

/**
 * A field counts as "present" when it exists with a non-empty value.
 * @param passport - the passport to read
 * @param key - the field key
 * @returns whether the field has a non-empty value
 */
function hasValue(passport: Passport, key: string): boolean {
  const f = fieldAt(passport, key);
  return !!f && f.value !== null && f.value !== undefined && f.value !== "";
}

/**
 * Read a field's raw value (or undefined when absent/empty).
 * @param passport - the passport to read
 * @param key - the field key
 * @returns the field value, or undefined when absent or empty
 */
function valueOf(passport: Passport, key: string): unknown {
  return hasValue(passport, key) ? fieldAt(passport, key)?.value : undefined;
}

/**
 * What a rule may know besides the passport: the evaluation time, passed in
 *  by the caller so date-gated rules are testable and flip without a release.
 */
export interface RuleContext {
  now: Date;
}

/** A conditional rule: given passport+template, produce zero or more findings. */
export interface ConditionalRule {
  id: string;
  run(passport: Passport, template: Template, ctx?: RuleContext): ComplianceFinding[];
}

/**
 * The English label of a template field. A template written by hand may leave
 * `label` out even though the type requires it.
 * @param field - the template field, if found
 * @returns the English label, or undefined when there is none
 */
function englishLabel(field: { label?: LocalizedString } | undefined): string | undefined {
  return field?.label?.en;
}

/**
 * English label for `key` from the template, with the raw key in parentheses for
 *  traceability. Falls back to the raw key alone when the template has no matching
 *  field or no English label — so the message is always actionable.
 * @param key - the field key
 * @param template - the template that may label the field
 * @returns the label with the key in parentheses, or the key alone
 */
function fieldLabel(key: string, template: Template): string {
  const field = template.fields.find((f) => f.key === key);
  const en = englishLabel(field);
  return en ? `${en} (${key})` : key;
}

// ── CC-1 · cross-cutting EU economic-operator rule ──────────────────
// Reg (EU) 2019/1020 Art. 4(1)+(2): a product may be placed on the
// market only if there is an EU-established operator. When the
// manufacturer is non-EU, that operator must be one of importer / AR /
// fulfilment service provider. This is GROUPED (any one satisfies) —
// NOT "AR required". We have no fulfilmentServiceProvider role, so the
// satisfying set is {importer, authorisedRepresentative}; if neither is
// present we warn (not critical) and point at the FSP escape hatch, to
// avoid a false-positive on a legitimately FSP-only arrangement.
const CC1: ConditionalRule = {
  id: "CC-1",
  run(passport) {
    const mfr = passport.parties?.manufacturer;
    // Trigger field absent → can't evaluate. Warn, don't assert.
    if (!mfr?.country) {
      return [
        {
          type: "unverifiable_conditional",
          severity: "warning",
          target: "manufacturer.country",
          regulation: "(EU) 2019/1020",
          article: "Art. 4",
          ruleId: "CC-1",
          why: "Manufacturer country is not set, so the EU economic-operator requirement couldn't be evaluated.",
          fix: "Set the manufacturer party's country so compliance with Art. 4 can be confirmed.",
        },
      ];
    }
    if (isEuEeaCountry(mfr.country)) return []; // EU/EEA manufacturer satisfies Art. 4 directly.

    const satisfied = !!passport.parties?.importer || !!passport.parties?.authorisedRepresentative;
    if (satisfied) return [];

    return [
      {
        type: "conditional_missing",
        severity: "warning",
        target: "importer|authorisedRepresentative",
        regulation: "(EU) 2019/1020",
        article: "Art. 4(1)(2)",
        ruleId: "CC-1",
        why: `Manufacturer is established outside the EU/EEA (${mfr.country}); EU placing on market requires an EU-established operator.`,
        fix: "Add an importer OR an authorised representative (or record a fulfilment service provider) established in the EU.",
      },
    ];
  },
};

// ── Battery · Reg (EU) 2023/1542 ────────────────────────────────────
// BAT-1: battery passport required IF category ∈ {LMT, EV, industrial>2kWh}.
// The template's `batteryCategory` enum already encodes the scope split
// (LMT, EV, industrial_gt_2kwh vs industrial_lte_2kwh, SLI, portable),
// so the ">2 kWh" line is an enum check, not kWh math.
const IN_SCOPE_BATTERY = new Set(["LMT", "EV", "industrial_gt_2kwh"]);
// Fields the passport must carry once it's an in-scope battery. Kept tight —
// only the identifiers Art. 77 hangs the passport on; broader field
// completeness is the static tier's job.
const BATTERY_PASSPORT_FIELDS = ["batteryUniqueIdentifier"] as const;

// BAT-2 · date gate, Art. 77(1): "From 18 February 2027 each LMT battery, each
// industrial battery with a capacity greater than 2 kWh and each electric vehicle
// battery … shall have an electronic record". Before that day the passport is
// recommended, not mandatory, so BAT-1's finding is a warning; from that day it is
// critical. Implemented inside BAT-1 because it changes BAT-1's severity and has
// no finding of its own. Midnight UTC is the flip.
export const BATTERY_PASSPORT_MANDATORY_FROM = "2027-02-18";
/**
 * Whether battery passports are mandatory at `now`: false before the date in
 * `BATTERY_PASSPORT_MANDATORY_FROM`, true from midnight UTC on that day.
 * @param now - the time to evaluate at
 * @returns whether battery passports are mandatory at that time
 */
export function batteryPassportMandatory(now: Date): boolean {
  return now.getTime() >= Date.parse(`${BATTERY_PASSPORT_MANDATORY_FROM}T00:00:00Z`);
}

const BAT1: ConditionalRule = {
  id: "BAT-1",
  run(passport, _template, ctx) {
    const cat = valueOf(passport, "batteryCategory");
    if (cat === undefined) {
      return [
        {
          type: "unverifiable_conditional",
          severity: "warning",
          target: "batteryCategory",
          regulation: "(EU) 2023/1542",
          article: "Art. 77(1)",
          ruleId: "BAT-1",
          why: "Battery category isn't set, so battery-passport scope (LMT / EV / industrial >2 kWh) couldn't be evaluated.",
          fix: "Set batteryCategory. Portable and SLI batteries are out of scope; LMT, EV and industrial >2 kWh require a battery passport.",
        },
      ];
    }
    // Out-of-scope categories (portable, SLI, industrial_lte_2kwh) → no obligation.
    if (typeof cat !== "string" || !IN_SCOPE_BATTERY.has(cat)) return [];

    const mandatory = batteryPassportMandatory(ctx?.now ?? new Date());
    const findings: ComplianceFinding[] = [];
    for (const key of BATTERY_PASSPORT_FIELDS) {
      if (!hasValue(passport, key)) {
        findings.push({
          type: "conditional_missing",
          severity: mandatory ? "critical" : "warning",
          target: key,
          regulation: "(EU) 2023/1542",
          article: "Art. 77(1)",
          ruleId: "BAT-1",
          why: mandatory
            ? `This is an in-scope battery (${cat}); a battery passport with its unique identifier is mandatory.`
            : `This is an in-scope battery (${cat}); the battery passport becomes mandatory on 18 February 2027 (Art. 77(1)), and its unique identifier is not set yet.`,
          // Battery Regulation Art. 77(3) names ISO/IEC 15459 "or their
          // equivalent"; a GS1 Digital Link URI is one conformant form. DID, DOI
          // and IEC 61406 are not 15459 identifiers and their equivalence is not
          // settled, so the fix points at a 15459 identifier, the safe choice.
          fix: `Provide ${key} — an ISO/IEC 15459 unique identifier, e.g. a GS1 Digital Link URI (Battery Regulation Art. 77(3) names ISO/IEC 15459 or an equivalent; a 15459 identifier is the safe choice until a delegated act replaces the reference with EN 18219).`,
        });
      }
    }
    return findings;
  },
};

// ── Battery · field-applicability (deck 27 May 2026, slide 36) ──────
// BAT-APP: not every Annex XIII field applies to every battery. The
// shared predicate (vendor/battery-applicability.ts) decides per field from
// batteryCategory + the batteryProfile classifiers. This rule turns that
// into findings WITHOUT ever blocking:
//   - a field that's `not_applicable` but FILLED → warning (likely
//     mis-entered or the battery is mis-classified). Never critical —
//     extra data isn't a compliance failure, just a flag.
//   - a gate whose trigger is absent (`unknown`) AND the dependent field
//     is filled → unverifiable_conditional warning (can't confirm the
//     field belongs; ask for the missing classifier).
// We deliberately do NOT emit "missing applicable field" here — required-
// field completeness is the static tier's job; this rule is purely about
// applicability, so it stays additive and can't double-count.
const BAT_APP: ConditionalRule = {
  id: "BAT-APP",
  run(passport, template) {
    const findings: ComplianceFinding[] = [];
    // Reuse the shared predicate so the verdict + editor read applicability
    // through ONE path (incl. the "pending AI flag = unknown" safety rule).
    const applicability = categoryFieldApplicability(passport, "battery");
    for (const gate of BATTERY_FIELD_GATES) {
      // Every key in a gate shares the gate's verdict; sample the first.
      const firstKey = gate.keys[0];
      const verdict = firstKey === undefined ? undefined : applicability[firstKey];
      if (verdict === "applies") continue;

      for (const key of gate.keys) {
        // A value the platform wrote (a template or product default, a derived
        // value) is not the user's entry: telling them to remove it, or to
        // classify the battery to justify it, points at data they never gave.
        const filled = hasValue(passport, key) && fieldAt(passport, key)?.source !== "system";
        const label = fieldLabel(key, template);
        if (verdict === "not_applicable" && filled) {
          findings.push({
            type: "invalid_format",
            severity: "warning",
            target: key,
            regulation: "(EU) 2023/1542",
            article: gate.article,
            ruleId: "BAT-APP",
            why: `${label} is filled but doesn't apply to this battery — ${gate.reason}`,
            fix: `Remove ${label}, or correct the battery classification (batteryCategory / battery profile).${gate.fixHint ? ` ${gate.fixHint}` : ""}`,
          });
        } else if (verdict === "unknown" && filled) {
          findings.push({
            type: "unverifiable_conditional",
            severity: "warning",
            target: key,
            regulation: "(EU) 2023/1542",
            article: gate.article,
            ruleId: "BAT-APP",
            why: `${label} is filled, but whether it applies couldn't be confirmed — ${gate.reason}`,
            fix: `Set the battery classification (has-BMS / rechargeable / external-storage / stationary-BESS) so applicability can be confirmed.${gate.fixHint ? ` ${gate.fixHint}` : ""}`,
          });
        }
      }
    }
    return findings;
  },
};

// ── Battery · Annex XIII 4(d) in-service warning ────────────────────
// BAT-INSERVICE: once the battery has an in-service signal (any use
// measurement received, or dateOfServiceEntry filled), use-data fields
// Annex XIII 4(d) are EXPECTED to be filled for EV, LMT, and
// industrial_gt_2kwh batteries. An empty field emits a WARNING — never
// a critical, never a publish block.
// The keys: ANNEX_XIII_4D_KEYS in vendor/battery-applicability.ts (the platform's
// one list for the rule and the in-service gate).

const IN_SERVICE_CATEGORIES = new Set(["EV", "LMT", "industrial_gt_2kwh"]);

const BAT_INSERVICE: ConditionalRule = {
  id: "BAT-INSERVICE",
  run(passport, template) {
    const serviceEntry = optionalFieldValue(passport.fields, "dateOfServiceEntry");
    const inService = passport.dynamicDataAsOf != null || (!!serviceEntry && serviceEntry !== "");

    if (!inService) return [];

    const cat = valueOf(passport, "batteryCategory");
    if (cat === undefined) return [];
    if (typeof cat !== "string" || !IN_SERVICE_CATEGORIES.has(cat)) return [];

    const findings: ComplianceFinding[] = [];
    for (const key of ANNEX_XIII_4D_KEYS) {
      // One datum, several forms: any filled member satisfies the group, and an
      // empty group is named once, by its first key.
      const group = ANNEX_XIII_4D_ALTERNATIVES.find((g) => g.includes(key));
      if (group && (group[0] !== key || group.some((k) => hasValue(passport, k)))) continue;
      if (!hasValue(passport, key)) {
        const label = fieldLabel(key, template);
        findings.push({
          type: "conditional_missing" as const,
          severity: "warning" as const,
          target: key,
          regulation: "(EU) 2023/1542",
          article: "Annex XIII 4(d)",
          ruleId: "BAT-INSERVICE",
          why: `${label} is expected now that this ${cat} battery is in service (Annex XIII 4(d): use data shall be recorded).`,
          fix: `Provide ${key} via the measurements API or directly. This battery has received a service signal and Annex XIII 4(d) data is expected.`,
        });
      }
    }
    return findings;
  },
};

// ── Battery · value validation (not just presence) ──────────────────
// BAT-VAL: the static tier + BAT-1 check fields are PRESENT; this rule
// checks the values that ARE present are PLAUSIBLE. Warnings, except a
// composition that names only a chemistry label on an in-scope battery from
// 18 Feb 2027 (see 1c). A malformed value is a data-quality flag for the reviewer,
// not a hard compliance failure (the reviewer owns the value per the
// "AI suggests, human approves" product stance). Two kinds of check:
//   (1) numeric-range: percentages must be 0–100; carbon footprints ≥ 0.
//   (2) correlated-requirement: a recorded hazardous substance MAY engage
//       the SCIP notification (WFD Art. 9(1)(i): only a Candidate List SVHC
//       above 0.1 % w/w in an article), so scipNotificationNumber is asked
//       for as a check, never as a stated obligation.
// Absent fields are skipped here (presence is BAT-1 / the static tier's
// job) so this rule stays additive and can't double-count.

/**
 * Parse a field value as a finite number, or undefined if not numeric.
 * @param passport - the passport to read
 * @param key - the field key
 * @returns the value as a finite number, or undefined when it is not numeric
 */
function numberOf(passport: Passport, key: string): number | undefined {
  if (!hasValue(passport, key)) return undefined;
  const raw = fieldAt(passport, key)?.value;
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

// Percentage fields that must sit within 0–100 when present.
const BATTERY_PERCENT_FIELDS = [
  "recycledContentCobalt",
  "recycledContentLithium",
  "recycledContentNickel",
  "recycledContentLead",
  "stateOfHealth",
  "stateOfCertifiedEnergy",
] as const;

// Carbon-footprint fields that must be ≥ 0 when present (kg CO2e/kWh).
const BATTERY_NONNEGATIVE_FIELDS = [
  "carbonFootprintTotal",
  "cfRawMaterialAcquisition",
  "cfMainProductProduction",
  "cfDistribution",
  "cfEndOfLifeRecycling",
] as const;

const BAT_VAL: ConditionalRule = {
  id: "BAT-VAL",
  run(passport, template, ctx) {
    const findings: ComplianceFinding[] = [];

    // (1a) percentages in [0, 100].
    for (const key of BATTERY_PERCENT_FIELDS) {
      const n = numberOf(passport, key);
      if (n !== undefined && (n < 0 || n > 100)) {
        const label = fieldLabel(key, template);
        findings.push({
          type: "invalid_format",
          severity: "warning",
          target: key,
          regulation: "(EU) 2023/1542",
          article: "Annex XIII",
          ruleId: "BAT-VAL",
          why: `${label} is ${String(n)}, outside the valid 0–100% range.`,
          fix: `Correct ${label} to a percentage between 0 and 100.`,
        });
      }
    }

    // (1b) carbon-footprint values ≥ 0.
    for (const key of BATTERY_NONNEGATIVE_FIELDS) {
      const n = numberOf(passport, key);
      if (n !== undefined && n < 0) {
        const label = fieldLabel(key, template);
        findings.push({
          type: "invalid_format",
          severity: "warning",
          target: key,
          regulation: "(EU) 2023/1542",
          article: "Art. 7",
          ruleId: "BAT-VAL",
          why: `${label} is ${String(n)}; a carbon-footprint value cannot be negative.`,
          fix: `Correct ${label} to a non-negative value (kg CO2e/kWh).`,
        });
      }
    }

    // (1c) detailed composition (Annex XIII 2(a), guidance DP 46): "detailed
    // composition, including materials used in the cathode, anode and
    // electrolyte". The law asks for the materials, not their quantities; a list
    // naming only a chemistry label is not a composition (Commission Battery
    // Passport FAQ §7.7: "not merely a general indication of chemistry such as
    // 'LFP'"). Annex XIII binds only where Art. 77(1) requires a passport, so the
    // label-only finding follows BAT-1's scope and date gate: none for an
    // out-of-scope category, a warning before 18 Feb 2027 or while the category
    // is unknown, critical from that day for an in-scope battery. Shares are
    // optional and are only checked when given.
    const cat = valueOf(passport, "batteryCategory");
    const outOfScope = cat !== undefined && !(typeof cat === "string" && IN_SCOPE_BATTERY.has(cat));
    const compositionCritical =
      cat !== undefined && !outOfScope && batteryPassportMandatory(ctx?.now ?? new Date());
    for (const key of COMPOSITION_FIELDS) {
      const a = analyzeComposition(valueOf(passport, key));
      if (!a) continue;
      const label = fieldLabel(key, template);
      if (a.materials === 0) {
        if (outOfScope) continue;
        findings.push({
          type: "invalid_format",
          severity: compositionCritical ? "critical" : "warning",
          target: key,
          regulation: "(EU) 2023/1542",
          article: "Annex XIII 2(a)",
          ruleId: "BAT-VAL",
          why: `${label} names no material, only ${a.chemistryLabels > 0 ? "a chemistry label" : "unnamed entries"}, which is a general indication of chemistry rather than the detailed composition Annex XIII 2(a) requires (Commission Battery Passport FAQ §7.7).`,
          fix: `List each material in ${label} as an entry with its substance (and its CAS number when known), down to a threshold of about 1 %, e.g. {substanceName: "Graphite", casNumber: "7782-42-5"}. A share of the battery's mass is optional.`,
        });
        continue;
      }
      if (a.outOfRange > 0) {
        findings.push({
          type: "invalid_format",
          severity: "warning",
          target: key,
          regulation: "(EU) 2023/1542",
          article: "Annex XIII 2(a)",
          ruleId: "BAT-VAL",
          why: `${String(a.outOfRange)} of the ${String(a.entries)} entries in ${label} give a weight share outside 0–100 %.`,
          fix: `Correct those shares to a value between 0 and 100 %, or remove them; a share is optional.`,
        });
      }
      if (a.shareSum > 100 + SHARE_SUM_TOLERANCE) {
        findings.push({
          type: "invalid_format",
          severity: "warning",
          target: key,
          regulation: "(EU) 2023/1542",
          article: "Annex XIII 2(a)",
          ruleId: "BAT-VAL",
          why: `The weight shares in ${label} add up to ${String(Math.round(a.shareSum * 10) / 10)} %, more than 100 %.`,
          fix: `Check the shares in ${label}; they are percentages of the battery's mass and cannot exceed 100 % in total.`,
        });
      }
    }

    // (2) correlated requirement: hazardous substance recorded ⇒ SCIP
    // notification expected. Skipped entirely when no hazardous substance
    // is recorded (obligation not engaged) — so it never fires spuriously.
    const hazardous = valueOf(passport, "hazardousSubstances");
    const hazardousList = Array.isArray(hazardous)
      ? hazardous
      : hazardous !== undefined
        ? [hazardous]
        : [];
    if (hazardousList.length > 0 && !hasValue(passport, "scipNotificationNumber")) {
      findings.push({
        type: "conditional_missing",
        severity: "warning",
        target: "scipNotificationNumber",
        // SCIP notification duty is Waste Framework Directive Art. 9(1)(i):
        // a supplier of an article (REACH Art. 3(33)) provides ECHA the
        // REACH Art. 33(1) information, i.e. a Candidate List SVHC above
        // 0.1 % w/w. A recorded hazardous substance (CLP-classified) is not
        // necessarily one, so the finding asks the reviewer to check.
        regulation: "2008/98/EC",
        article: "Art. 9(1)(i)",
        ruleId: "BAT-VAL",
        why: "A hazardous substance is recorded but no SCIP notification number is set. A SCIP notification is required when an article contains a REACH Candidate List substance (SVHC) above 0.1 % w/w.",
        fix: "Check whether a recorded substance is on the Candidate List above 0.1 % w/w; if so, record scipNotificationNumber for the SCIP notification.",
      });
    }

    return findings;
  },
};

// ── CHEM-1 · SVHC in articles (REACH Art. 33, SCIP) — warning tier ──────
// REACH (EC) No 1907/2006 Art. 33(1): a supplier of an article containing a
// Candidate List substance "in a concentration above 0,1 % weight by weight
// (w/w)" gives the recipient safe-use information, "as a minimum, the name of
// that substance". WFD 2008/98/EC Art. 9(1)(i) adds the SCIP notification to
// ECHA for the same articles. Neither duty puts the information in a passport,
// so CHEM-1 only checks that what the passport already records is consistent:
// always a warning, and only where a field exists that clears it. Articles
// only — detergents and paints are mixtures (SDS, REACH Art. 31).
function svhcDeclared(passport: Passport, key: string): boolean {
  const v = valueOf(passport, key);
  return v === true || (typeof v === "string" && ["true", "yes"].includes(v.trim().toLowerCase()));
}
function nonEmptyList(passport: Passport, key: string): boolean {
  const v = valueOf(passport, key);
  return Array.isArray(v) ? v.length > 0 : v !== undefined;
}
function scipFinding(target: string, trigger: string): ComplianceFinding {
  return {
    type: "conditional_missing",
    severity: "warning",
    target,
    regulation: "2008/98/EC",
    article: "Art. 9(1)(i)",
    ruleId: "CHEM-1",
    why: `${trigger}, but no SCIP notification is recorded. An article containing a REACH Candidate List substance above 0.1 % w/w must be notified to ECHA's SCIP database; recording the notification here is a consistency check, not a passport duty.`,
    fix: `If a Candidate List substance is above 0.1 % w/w, record ${target}; if none is, correct the SVHC field.`,
  };
}

const CHEM1_ELECTRONICS: ConditionalRule = {
  id: "CHEM-1",
  run(passport) {
    if (!svhcDeclared(passport, "svhcPresent") || hasValue(passport, "scipNotificationId"))
      return [];
    return [scipFinding("scipNotificationId", "The product is recorded as containing an SVHC")];
  },
};

const CHEM1_STEEL: ConditionalRule = {
  id: "CHEM-1",
  run(passport) {
    if (
      !svhcDeclared(passport, "svhcPresent") ||
      nonEmptyList(passport, "svhcCandidateListSubstances")
    )
      return [];
    return [
      {
        type: "conditional_missing",
        severity: "warning",
        target: "svhcCandidateListSubstances",
        regulation: "(EC) No 1907/2006",
        article: "Art. 33(1)",
        ruleId: "CHEM-1",
        why: "The product is recorded as containing an SVHC, but no substance is named. REACH Art. 33(1) requires the supplier of an article to give recipients, as a minimum, the name of a Candidate List substance present above 0.1 % w/w; recording it here is a consistency check, not a passport duty.",
        fix: "Name each Candidate List substance above 0.1 % w/w in svhcCandidateListSubstances, or correct svhcPresent.",
      },
    ];
  },
};

const CHEM1_FURNITURE: ConditionalRule = {
  id: "CHEM-1",
  run(passport) {
    if (
      !nonEmptyList(passport, "svhcCandidateListSubstances") ||
      hasValue(passport, "scipNotificationNumber")
    )
      return [];
    return [scipFinding("scipNotificationNumber", "Candidate List substances are recorded")];
  },
};

// ── Construction · CPR: Reg (EU) No 305/2011 today, (EU) 2024/3110 later ──
// CON-1: a product covered by a harmonised technical specification cannot
// declare CE marking `not_applicable` — coverage is exactly what engages
// the DoP/DoC obligation. The binding text today is Reg 305/2011: Art. 4(1)
// ("When a construction product is covered by a harmonised standard … the
// manufacturer shall draw up a declaration of performance") and Art. 8(2)
// (the CE marking "shall be affixed" to those products). Reg 2024/3110 keeps
// those articles for products under the standards already cited (Art. 95(3),
// (8)); its own economic-operator obligations reach a product family only one
// year after an Art. 5(8) or 6(1) implementing act covers it (Art. 95(9)),
// and none is adopted yet. Cite 2024/3110 Art. 13 only from that point. `ceMarkingStatus` is NOT a required field — CE
// marking under the CPR applies only where a harmonised technical
// specification or an ETA covers the product, and a product covered by
// neither cannot be CE-marked at all, so requiring it statically would force
// a value on steel mill products and much rebar. This rule is what carries
// the obligation instead: it engages only once coverage is declared, which
// is exactly the condition the law attaches. Hence the absence branch below
// — the static tier no longer catches a missing value here.
// NB: the CPR's *DPP* provisions cannot apply yet (future delegated act)
// — only this DoP/DoC conditional is binding today.
const CON1: ConditionalRule = {
  id: "CON-1",
  run(passport) {
    const hsRef = valueOf(passport, "harmonizedStandardReference");
    // No harmonised spec referenced → DoP/DoC obligation not engaged here.
    if (hsRef === undefined) return [];

    if (!hasValue(passport, "ceMarkingStatus")) {
      return [
        {
          type: "unverifiable_conditional",
          severity: "warning",
          target: "ceMarkingStatus",
          regulation: "(EU) No 305/2011",
          article: "Art. 4(1), Art. 8(2)",
          ruleId: "CON-1",
          why: "A harmonised technical specification is referenced, but CE marking status isn't recorded, so the Declaration of Performance & Conformity obligation couldn't be evaluated.",
          fix: "Record ceMarkingStatus for the referenced harmonised standard.",
        },
      ];
    }

    if (valueOf(passport, "ceMarkingStatus") === "not_applicable") {
      return [
        {
          type: "conditional_missing",
          severity: "critical",
          target: "ceMarkingStatus",
          regulation: "(EU) No 305/2011",
          article: "Art. 4(1), Art. 8(2)",
          ruleId: "CON-1",
          why: "The product references a harmonised technical specification, which engages the Declaration of Performance & Conformity obligation — CE marking cannot then be 'not_applicable'.",
          fix: "Set ceMarkingStatus to `marked` (or `pending` while assessment is under way), or remove the harmonised-standard reference if the product is not covered by one.",
        },
      ];
    }
    return [];
  },
};

// ── CE-1 · cross-category CE-marking coherence ──────────────────────
// Two fields describe CE marking: `ceMarking` (does the article bear the
// mark?) and `ceMarkingStatus` (what state is the conformity assessment
// in?). They must agree.
//
// A CE marking never *expires* — the mark is a permanent legal assertion
// about a product model. What expires is the certificate or Declaration of
// Performance behind it, which is why `expired` is not one of the states.
//
// Where the regulation mandates the mark unconditionally (battery Art. 20,
// electronics LVD/EMC Arts. 16-17, toys 2009/48/EC Art. 17) both fields are
// statically required and this rule only checks coherence. Where
// applicability is itself conditional on coverage by a harmonised technical
// specification (construction and steel under CPR), `ceMarking` is not
// statically required — this rule demands it once the status says the mark
// applies.
const CE1: ConditionalRule = {
  id: "CE-1",
  run(passport) {
    const status = valueOf(passport, "ceMarkingStatus");
    if (status === undefined) return []; // static tier already requires it

    const bears = valueOf(passport, "ceMarking");

    // The mark applies → the article must say whether it bears it.
    if ((status === "marked" || status === "pending") && bears === undefined) {
      return [
        {
          type: "conditional_missing",
          severity: "critical",
          target: "ceMarking",
          article: "CE marking",
          ruleId: "CE-1",
          why: `CE marking status is "${status}", so whether the product bears the CE mark must be recorded.`,
          fix: "Set ceMarking to true or false.",
        },
      ];
    }

    // `not_applicable` means the product is outside every CE regime.
    // Claiming the mark is affixed contradicts that.
    if (status === "not_applicable" && bears === true) {
      return [
        {
          type: "invalid_format",
          severity: "critical",
          target: "ceMarking",
          article: "CE marking",
          ruleId: "CE-1",
          why: "The product is marked as bearing the CE mark while its CE marking status is 'not_applicable'. A product outside every CE regime cannot lawfully bear the mark.",
          fix: "Either set ceMarking to false, or correct ceMarkingStatus to `marked`.",
        },
      ];
    }

    // Declared `marked` but the article does not bear it.
    if (status === "marked" && bears === false) {
      return [
        {
          type: "invalid_format",
          severity: "warning",
          target: "ceMarking",
          article: "CE marking",
          ruleId: "CE-1",
          why: "CE marking status is 'marked' but the product is recorded as not bearing the CE mark.",
          fix: "Set ceMarking to true, or change ceMarkingStatus to `pending` if the assessment is not complete.",
        },
      ];
    }

    return [];
  },
};

// ── BAT-CONS · cross-field consistency (battery) ────────────────────
// Values tied by physics or definition that contradict each other: energy vs
// V × Ah, density, voltage order, temperature ranges, the Annex IV Part B(2)
// power ratio, in-service values above the original, capacity fade, the
// Art. 8(1) recycled split, impossible zeros, and GS1 identifiers naming
// another unit. The checks live in `vendor/battery-consistency.ts` (a
// byte-identical platform mirror); this rule only turns them into findings.
// Always a warning: the person reviewing owns the value. The citation is the
// target field's own `regulationRef`, so it moves with the template.

/**
 * The passport's own GS1 identifier: `identifier` when it is GS1, else the
 * deprecated `gs1` block (the same precedence as `@tracepass/dpp-identifiers`).
 * @param passport the passport
 * @returns its GTIN and serial, or undefined for a non-GS1 identifier
 */
function ownGs1(passport: Passport): { gtin: string; serialNumber: string } | undefined {
  const id = passport.identifier;
  if (id !== undefined) {
    return id.scheme === "gs1" ? { gtin: id.gtin, serialNumber: id.serialNumber } : undefined;
  }
  // The deprecated alias is read on purpose: a passport stored before
  // `identifier` existed carries only `gs1`.
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- legacy passports carry only gs1
  const gs1 = passport.gs1;
  return gs1 === undefined ? undefined : { gtin: gs1.gtin, serialNumber: gs1.serialNumber };
}

const BAT_CONS: ConditionalRule = {
  id: "BAT-CONS",
  run(passport, template) {
    const own = ownGs1(passport);
    const issues = checkBatteryConsistency({
      num: (key) => numberOf(passport, key),
      str: (key) => {
        const v = passport.fields[key]?.value;
        return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
      },
      label: (key) => fieldLabel(key, template),
      ...(own === undefined ? {} : { ownGs1: own }),
    });
    return issues.map((issue) => {
      const ref = template.fields.find((f) => f.key === issue.target)?.regulationRef;
      return {
        type: "inconsistent_values" as const,
        severity: "warning" as const,
        target: issue.target,
        regulation: "(EU) 2023/1542",
        article: ref?.provision ?? ref?.article ?? "Annex XIII",
        ruleId: "BAT-CONS",
        why: issue.why,
        fix: issue.fix,
      };
    });
  },
};

// ── IMP-1 · importer contact details (battery) ──────────────────────
// Battery Regulation Art. 41(3): importers indicate on the battery their name,
// registered trade name or registered trade mark, postal address with a single
// contact point, and (if available) web and email address. A marking duty, not
// passport content, so a WARNING, never a block. Fires only when the importer
// is the operator placing the battery on the market: no approved EU/EEA
// manufacturer (a pending manufacturer counts as absent).
const IMP1: ConditionalRule = {
  id: "IMP-1",
  run(passport) {
    const imp = passport.parties?.importer;
    if (!imp || imp.status === "pending_review") return [];
    const rawMfr = passport.parties?.manufacturer;
    const mfr = rawMfr && rawMfr.status !== "pending_review" ? rawMfr : undefined;
    if (mfr && isEuEeaCountry(mfr.country)) return [];

    const missingTradeName = !imp.tradeName;
    const missingAddress = !imp.postalAddress;
    if (!missingTradeName && !missingAddress) return [];

    const missing = [
      missingTradeName ? "trade name or registered trade mark" : "",
      missingAddress ? "postal address" : "",
    ]
      .filter(Boolean)
      .join(" and ");

    return [
      {
        type: "conditional_missing" as const,
        severity: "warning" as const,
        target: "importer.tradeName|importer.postalAddress",
        regulation: "(EU) 2023/1542",
        article: "Art. 41(3)",
        ruleId: "IMP-1",
        why: `The importer's ${missing} ${missingTradeName && missingAddress ? "are" : "is"} missing. Art. 41(3) requires importers to indicate their name, registered trade name or mark, and postal address on the battery.`,
        fix: "Add the importer's trade name and postal address to its party record.",
      },
    ];
  },
};

/**
 * Conditional-rule registry. Categories ABSENT from this map have no
 * binding conditionals in force → the engine reports them `static-only`.
 * CC-1 runs for every category and is composed in by the engine, so it
 * is NOT listed per-category here.
 */
export const CONDITIONAL_RULES: Record<string, ConditionalRule[]> = {
  battery: [BAT1, BAT_APP, BAT_INSERVICE, BAT_VAL, BAT_CONS, CE1, IMP1],
  construction: [CON1, CE1],
  electronics: [CE1, CHEM1_ELECTRONICS],
  furniture: [CHEM1_FURNITURE],
  steel: [CE1, CHEM1_STEEL],
  toys: [CE1],
};

/** The cross-cutting rule the engine runs for every category. */
export const CROSS_CUTTING_RULES: ConditionalRule[] = [CC1];
