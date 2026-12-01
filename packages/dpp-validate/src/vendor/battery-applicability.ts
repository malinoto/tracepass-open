/**
 * Battery field-applicability predicate — the SINGLE source of truth for
 * "does this Annex XIII field apply to *this* battery?", consumed by both:
 *
 *   - the compliance verdict engine (rules.ts) — flags a filled field that
 *     doesn't apply, or warns when applicability can't be determined; and
 *   - the passport editor UI (PassportEditor.tsx) — soft-collapses
 *     not-applicable fields so a reviewer isn't asked for data the
 *     regulation doesn't require for their battery type.
 *
 * Source: DG GROW battery-passport webinar 27 May 2026, slide 36
 * (per-category applicability matrix) + the cross-reference/scope-gate
 * slides; Reg. (EU) 2023/1542 Art. 14(1) + Annex VII Parts A and B.
 * Analysis: knowledgebase/regulations/dpp-battery-webinar-2026-05.md.
 * Spec home: knowledgebase/regulations/dpp-conditional-rules.md.
 *
 * Design contract — the SAFETY rule that makes A safe:
 *   "unknown" (a gate's trigger field is absent) ⇒ treat as APPLIES for the
 *   UI (show the field) and as `unverifiable_conditional` for the verdict
 *   (warn, never assert). We NEVER hide or suppress a field on uncertainty —
 *   a mis-classified battery must never lose a legally-required field.
 *
 * Triggers:
 *   - batteryCategory  — a real template field in battery.json (enum: LMT |
 *                        EV | industrial_gt_2kwh | industrial_lte_2kwh | SLI
 *                        | portable). Read from `passport.fields`.
 *   - hasBMS, rechargeable, externalStorageOnly, isStationaryBess — tri-state
 *                        booleans on `passport.batteryProfile` (a separate
 *                        block, NOT template fields — keeps the template's
 *                        field count intact). Absent ⇒ the dependent gate
 *                        resolves to "unknown" (show + warn), not a guess.
 *
 * Pure + IO-free → unit-tested in tests/compliance/battery-applicability.test.ts.
 */

import type { Passport } from "@tracepass/dpp-types";
import { resolveConditionProfile } from "./condition-profile.js";
import { IN_SCOPE_BATTERY_CATEGORIES } from "./battery-scope.js";
import { passportSubcategory } from "./subcategory.js";
import { fieldAt, optionalFieldValue } from "./field-emptiness.js";

/**
 * Whether a gated field applies to a passport: `unknown` when the deciding flag is missing or unconfirmed.
 */
export type Applicability = "applies" | "not_applicable" | "unknown";

/**
 * Battery categories that are *in scope* for a battery passport at all.
 *  Re-exported from the shared definition so this module's consumers keep
 *  importing it from here; the passport-level scope gate is rules.ts BAT-1.
 */
export { IN_SCOPE_BATTERY_CATEGORIES };

/**
 * Field keys whose applicability is conditional, with a short reason +
 *  the deck article they map to. Everything NOT listed here is always
 *  "applies". Kept as data so the rules engine + editor can enumerate the
 *  conditional set and so a reader can audit each gate against the deck.
 */
/** Remediation for the gates that depend on `isStationaryBess`. */
const SBESS_FIX_HINT =
  "For an industrial (>2 kWh) battery, confirm whether it is a stationary battery energy storage system: Art. 14 state-of-health and Annex VII expected-lifetime data apply only to stationary storage systems, LMT and (for state of health) EV batteries.";

/**
 * A rule that decides whether a set of fields applies to a passport, with the article that mandates it.
 */
export interface FieldGate {
  /** Template field keys this gate governs. */
  keys: string[];
  /** Regulation article / annex point reference, for the verdict citation. */
  article: string;
  /** One-line reason, surfaced in the verdict + editor tooltip. */
  reason: string;
  /** Extra remediation, for gates that turn on the stationary-storage flag. */
  fixHint?: string;
  /**
   * ISO-8601 date from which the underlying provision is mandatory.
   * Before this date `categoryFieldApplicability` returns "unknown" for fields
   * governed by this gate, so they produce a warning but never a hard block.
   * After this date the gate's `decide()` result is used as-is.
   */
  mandatoryFrom?: string;
  /**
   * `false` for a gate that only decides WHERE a field may be filled, never
   * that it MUST be. `categoryFieldApplicability` then leaves an "applies"
   * verdict out of the map (every consumer reads an absent key as "applies"),
   * so the publish gate never promotes the field's `conditional` entry to a
   * hard block; "not_applicable" and "unknown" still flow through for the
   * warnings and the editor. For an optional field no data point mandates.
   */
  promotes?: false;
  /**
   * `true` marks a TEMPORAL gate: the field's applicability depends on
   * an event that the measurement itself may trigger (e.g. the in-service
   * signal). The measurements validator must NOT reject a write on
   * `not_applicable` when this flag is set — doing so would create an
   * impossible bootstrap where the measurement that sets the signal is
   * blocked because the signal isn't yet set.
   *
   * Only the Annex XIII 4(d) gate should carry this flag. Other
   * `promotes: false` gates (e.g. `stateOfHealth`) remain hard category
   * exclusions and MUST still reject writes on `not_applicable`.
   */
  temporal?: true;
  /** Decide applicability from the resolved trigger values. */
  decide(t: Triggers): Applicability;
}

interface Triggers {
  /** Sub-category value read from the passport (batteryCategory / detergentUserType / …). */
  category: string | undefined;
  // ── Battery flags ─────────────────────────────────────────────────────────
  hasBMS: boolean | undefined;
  rechargeable: boolean | undefined;
  externalStorageOnly: boolean | undefined;
  isStationaryBess: boolean | undefined;
  /**
   * True when the battery has received any in-service signal:
   *   • `dynamicDataAsOf` is set (a use measurement has materialized), OR
   *   • `dateOfServiceEntry` field has a non-empty value.
   * False until either signal arrives. Never undefined — readTriggers always
   * derives it (false = pre-service, true = in-service).
   */
  isInService?: boolean;
  // ── Detergents flags (phase 2) — optional for backward compat with tests
  // that call gate.decide() directly with battery-only trigger shapes.
  microorganismsAdded?: boolean | undefined;
  sdsProvided?: boolean | undefined;
  // ── Toys flags (phase 2) — optional for same reason ──────────────────────
  containsAllergenicFragrances?: boolean | undefined;
  alsoUnderOtherActs?: boolean | undefined;
  /**
   * Field-derived tri-state: resolves whether a named passport field has an
   * approved, non-empty value.
   *   true      — field present + approved
   *   undefined — field present but pending_review (unknown → no hard block)
   *   false     — field absent or empty
   * Optional for backward compat; absent ≡ false (field not present).
   */
  fieldPresent?(key: string): boolean | undefined;
}

/**
 * Resolve a profile flag to a confirmed boolean. Only an `approved` flag
 * counts — a `pending_review` (AI-suggested, unconfirmed) flag resolves to
 * `undefined` ("unknown") so it can NEVER hard-hide a field. This is the
 * safety contract: AI may suggest, but gating tightens only on confirmation.
 *
 * Accepts any object with `value: boolean` and `status: string` — works for
 * both the legacy `BatteryProfileFlag` and the new `ConditionFlag`.
 * @param flag - the profile flag to resolve
 * @returns the flag value when approved, otherwise undefined
 */
function confirmed(flag: { value: boolean; status: string } | undefined): boolean | undefined {
  if (!flag) return undefined;
  return flag.status === "approved" ? flag.value : undefined;
}

function readTriggers(passport: Passport, templateCategory = "battery"): Triggers {
  // Sub-category value (batteryCategory / detergentUserType / …) read through the
  // SUBCATEGORY_FIELD map; undefined for categories with no map entry (e.g. toys).
  const category = passportSubcategory(templateCategory, passport.fields);
  const serviceEntry = optionalFieldValue(passport.fields, "dateOfServiceEntry");
  // Use the canonical accessor so conditionProfile (new) and batteryProfile
  // (legacy) both work through the same path.
  const profile = resolveConditionProfile(passport);
  return {
    category,
    // Battery flags
    hasBMS: confirmed(profile["hasBMS"]),
    // A stationary battery energy storage system stores energy from and
    // delivers it to the grid or end-users (Art. 3), so it is "designed to be
    // electrically recharged": rechargeable by definition. A confirmed
    // rechargeable flag still wins.
    rechargeable:
      confirmed(profile["rechargeable"]) ??
      (confirmed(profile["isStationaryBess"]) === true ? true : undefined),
    externalStorageOnly: confirmed(profile["externalStorageOnly"]),
    isStationaryBess: confirmed(profile["isStationaryBess"]),
    // Detergents flags (phase 2)
    microorganismsAdded: confirmed(profile["microorganismsAdded"]),
    sdsProvided: confirmed(profile["sdsProvided"]),
    // Toys flags (phase 2)
    containsAllergenicFragrances: confirmed(profile["containsAllergenicFragrances"]),
    alsoUnderOtherActs: confirmed(profile["alsoUnderOtherActs"]),
    // In-service signal: any measurement received (dynamicDataAsOf set by the
    // measurements materialiser) OR the dateOfServiceEntry field has a value.
    // This is a plain boolean — absent field or no measurement = false (pre-service).
    isInService: passport.dynamicDataAsOf != null || (!!serviceEntry && serviceEntry !== ""),
    // Field-derived tri-state: approved non-empty → true; pending_review → undefined; absent → false
    fieldPresent: (key: string): boolean | undefined => {
      const f = fieldAt(passport, key);
      if (f?.value == null || f.value === "") return false;
      return f.status === "approved" ? true : undefined;
    },
  };
}

/**
 * Is this battery an Art. 14(1) subject (state-of-health / expected-lifetime
 * data applies)?  Art. 14(1) covers EV, LMT, and stationary battery energy
 * storage systems — NOT other industrial batteries.
 *
 * Returns:
 *   true      — EV or LMT (deterministic from category alone)
 *   true/false — industrial_gt_2kwh resolved through isStationaryBess
 *   undefined — category absent (cannot determine) or
 *               industrial_gt_2kwh with isStationaryBess unconfirmed
 *   false     — any other category (portable, SLI, industrial_lte_2kwh)
 * @param t - the triggers read from the passport
 * @returns whether the battery is an Art. 14(1) subject, or undefined when it cannot be determined
 */
function art14Subject(t: Triggers): boolean | undefined {
  if (t.category === undefined) return undefined;
  if (t.category === "EV" || t.category === "LMT") return true;
  if (t.category === "industrial_gt_2kwh") return t.isStationaryBess;
  return false;
}

/**
 * The Art. 10(1) subjects: EV and LMT batteries are rechargeable by definition,
 * so the flag is irrelevant for them; for industrial_gt_2kwh it is decisive.
 * @param t - the triggers read from the passport
 * @returns the applicability of the Art. 10(1) fields
 */
function rechargeableOrEvLmt(t: Triggers): Applicability {
  if (t.category === "EV" || t.category === "LMT") return "applies";
  if (t.rechargeable === undefined) return "unknown";
  return t.rechargeable ? "applies" : "not_applicable";
}

/**
 * Annex VII Part A + B applicability: applies for LMT; for industrial_gt_2kwh
 * only when confirmed as a stationary BESS; not_applicable for EV and all
 * other categories; unknown when category is absent or isStationaryBess unset.
 *
 * Used for: the Annex VII Part A cluster (remaining capacity, pack resistance,
 * etc.) and the Annex VII Part B cluster (expected-lifetime: capacity/energy
 * throughput, date of service entry).
 * @param t - the triggers read from the passport
 * @returns the applicability of the Annex VII fields
 */
function sbessOrLmt(t: Triggers): Applicability {
  if (t.category === undefined) return "unknown";
  // Annex VII data lives in the BMS (Art. 14(1)); a battery confirmed to have
  // none owes none of it (Commission battery FAQ §8.5). Unknown stays as before.
  if (t.hasBMS === false) return "not_applicable";
  if (t.category === "LMT") return "applies";
  if (t.category === "industrial_gt_2kwh") {
    if (t.isStationaryBess === true) return "applies";
    if (t.isStationaryBess === false) return "not_applicable";
    return "unknown";
  }
  // EV uses SOCE instead; portable / SLI / industrial_lte_2kwh are out of scope.
  return "not_applicable";
}

/**
 * The conditional gates, one per applicability rule from the deck. Order
 * doesn't matter — each governs a disjoint set of field keys.
 */
/** Battery Regulation Art. 8(1): the earliest date recycled-content documentation applies. */
export const BATTERY_RECYCLED_CONTENT_EARLIEST = "2028-08-18";

/**
 * Annex XIII 4(d) use data: the fields the in-service gate below and the
 * BAT-INSERVICE rule (rules.ts) both act on. One list, so the two cannot drift.
 * Not every field citing 4(d): 4(d) names cycles, negative events (accidents
 * among them) and "periodically recorded" operating conditions and state of
 * charge. `temperatureInformation` is a single design/operating figure, not a
 * periodic record, and `accidentsInformationUrl` is a link form of the accidents
 * `negativeEvents` already holds. Two keys record the same datum in different
 * forms: see `ANNEX_XIII_4D_ALTERNATIVES`.
 */
export const ANNEX_XIII_4D_KEYS = [
  "numberOfFullEquivalentChargingCycles",
  "numberOfChargingEvents",
  "negativeEvents",
  "temperatureConditionsHistorical",
  "stateOfChargeHistogram",
  "numberOfDischargingCycles",
  "currentStateOfCharge",
] as const;

/**
 * Groups of `ANNEX_XIII_4D_KEYS` that record ONE 4(d) datum in different forms:
 * any filled member satisfies the group. 4(d) asks for "the number of charging
 * and discharging cycles"; a plain count and a full-equivalent count both give
 * it, so a battery holding either is not short of the other. The first key is
 * the one named when the whole group is empty.
 */
export const ANNEX_XIII_4D_ALTERNATIVES: ReadonlyArray<readonly string[]> = [
  ["numberOfDischargingCycles", "numberOfFullEquivalentChargingCycles"],
];

export const BATTERY_FIELD_GATES: FieldGate[] = [
  {
    // Deck 1(k): "capacity threshold for exhaustion (only for electric
    // vehicle batteries)". Resolvable today — trigger is batteryCategory.
    keys: ["capacityThresholdForExhaustion"],
    article: "Annex XIII 1(k)",
    reason: "Capacity threshold for exhaustion applies only to electric-vehicle (EV) batteries.",
    decide: (t: Triggers): Applicability => {
      if (t.category === undefined) return "unknown";
      return t.category === "EV" ? "applies" : "not_applicable";
    },
  },
  {
    // Annex XIII 4(b) / Art. 14(1): state of health applies to stationary
    // battery energy storage systems (SBESS), LMT, and EV batteries — and
    // only when they have a battery management system. A plain industrial
    // battery that is NOT a stationary ESS does NOT owe state-of-health data.
    // art14Subject encodes the Art. 14(1) subject set; hasBMS is the second
    // condition. Either being false → not_applicable; either absent → unknown.
    keys: ["stateOfHealth"],
    article: "Annex XIII 4(b) / Art. 14",
    // No official data point: Annex XIII 4(b) is DP 61 (SOCE, EV) and
    // DP 62-66 (LMT / stationary) in the DG GROW guidance (v3.2), with no
    // stand-alone state-of-health percentage. The field stays optional
    // wherever it applies; the gate only says where it must NOT be filled.
    promotes: false,
    fixHint: SBESS_FIX_HINT,
    reason:
      "State of health (Art. 14) applies only to stationary battery energy storage systems, LMT, and EV batteries that have a battery management system (BMS). A plain industrial (>2 kWh) battery that is not a stationary storage system does not owe this data.",
    decide: (t: Triggers): Applicability => {
      const a14 = art14Subject(t);
      // Either axis definitively false → field does not apply.
      if (a14 === false || t.hasBMS === false) return "not_applicable";
      // Either axis unknown (category absent, or SBESS unconfirmed) → cannot determine.
      if (a14 === undefined || t.hasBMS === undefined) return "unknown";
      // Both confirmed true → applies.
      return "applies";
    },
  },
  {
    // Deck (c): carbon footprint cross-references Art. 7, which is
    // rechargeable-only ("If the battery is non-rechargeable, (c) remains
    // empty"). rechargeable absent ⇒ unknown.
    keys: [
      "carbonFootprintTotal",
      "carbonFootprintPerformanceClass",
      "carbonFootprintLabel",
      "carbonFootprintStudyUrl",
      "cfRawMaterialAcquisition",
      "cfMainProductProduction",
      "cfDistribution",
      "cfEndOfLifeRecycling",
    ],
    article: "Annex XIII 1(c) / Art. 7",
    reason: "Carbon-footprint declaration applies only to rechargeable batteries.",
    decide: (t: Triggers): Applicability => {
      if (t.rechargeable === undefined) return "unknown";
      return t.rechargeable ? "applies" : "not_applicable";
    },
  },
  {
    // Deck (e): recycled content cross-references Art. 8 ("If the battery
    // has external storage only, (e) remains empty"). externalStorageOnly
    // absent ⇒ unknown.
    keys: [
      "recycledContentCobalt",
      "recycledContentLead",
      "recycledContentLithium",
      "recycledContentNickel",
      "recycledContentDocumentation",
      // The pre/post-consumer split shares are NOT here. Art. 8(1) documents one
      // share per metal, "recovered from battery manufacturing waste or
      // post-consumer waste", and Annex XIII 1(e) carries only that
      // documentation; the DG GROW data-points guidance has no split data point.
      // The split fields are a voluntary breakdown, so no gate may make them a
      // publish block (they were, for every EV and LMT battery).
    ],
    article: "Annex XIII 1(e) / Art. 8",
    reason:
      "Recycled-content information does not apply to industrial batteries with exclusively external storage.",
    // Art. 8(1): from 18 Aug 2028 or 24 months after the methodology delegated
    // act enters into force, whichever is later (LMT: 18 Aug 2033). Before the
    // earliest date the duty cannot apply, so the gate cannot block.
    mandatoryFrom: BATTERY_RECYCLED_CONTENT_EARLIEST,
    decide: (t: Triggers): Applicability => {
      // Art. 8(1) exempts only "industrial batteries … except those with
      // exclusively external storage"; EV and LMT batteries owe it regardless.
      if (t.category !== undefined && t.category !== "industrial_gt_2kwh") return "applies";
      if (t.externalStorageOnly === undefined) return "unknown";
      return t.externalStorageOnly ? "not_applicable" : "applies";
    },
  },
  {
    // Annex XIII 4(b) / Art. 14: state of certified energy (SOCE) applies
    // only to electric-vehicle (EV) batteries. Resolvable from batteryCategory.
    keys: ["stateOfCertifiedEnergy"],
    article: "Annex XIII 4(b) / Art. 14",
    reason:
      "State of certified energy (SOCE) applies only to electric-vehicle (EV) batteries that have a battery management system (BMS).",
    decide: (t: Triggers): Applicability => {
      if (t.category === undefined) return "unknown";
      if (t.category !== "EV") return "not_applicable";
      // SOCE is Art. 14 state-of-health data, held in the BMS; FAQ §8.5.
      return t.hasBMS === false ? "not_applicable" : "applies";
    },
  },
  {
    // Annex XIII 4(b) / Art. 14 / Annex VII Part A: remaining capacity and
    // self-discharge evolution apply only to SBESS and LMT batteries — NOT EV
    // (which has SOCE instead), and NOT plain industrial batteries that are
    // not stationary storage systems.
    // Art. 14(1) subjects: SBESS + LMT + EV. Annex VII Part A applies to
    // SBESS + LMT. sbessOrLmt() resolves this correctly.
    // Part A points 2, 3 and 5 are owed only "where possible", and the initial
    // self-discharge rate is not named by the law at all; both sit in
    // non-promoting gates below.
    // NOTE: roundTripEfficiencyFade (DP 58) is "if applicable" in ALL THREE
    // guidance columns and therefore is NOT in this gate — it applies to EV too.
    keys: ["remainingCapacity", "evolutionOfSelfDischargeRate"],
    article: "Annex XIII 4(b) / Art. 14 / Annex VII Part A",
    fixHint: SBESS_FIX_HINT,
    reason:
      "Remaining capacity and self-discharge evolution (Annex VII Part A) apply only to LMT batteries and stationary battery energy storage systems that have a battery management system (BMS), not EV or non-stationary industrial batteries.",
    decide: sbessOrLmt,
  },
  {
    // Annex VII Part A(4) names only the "evolution of self-discharging rates";
    // no provision of the Regulation names an initial self-discharge rate. It is
    // the baseline the evolution is measured from, and guidance v3.2 has no
    // data point for it (its DP 65 is the evolution). Same subjects as the
    // Part A cluster, but it must never become a publish duty, so the gate does
    // not promote; it only marks where the field must NOT be filled (EV,
    // non-stationary industrial).
    keys: ["initialSelfDischargeRate"],
    article: "Annex XIII 4(b) / Annex VII Part A(4)",
    promotes: false,
    fixHint: SBESS_FIX_HINT,
    reason:
      "The initial self-discharge rate is the baseline for the self-discharge evolution of Annex VII Part A, which applies only to LMT batteries and stationary battery energy storage systems that have a battery management system (BMS), not EV or non-stationary industrial batteries. The Regulation does not require it as a value of its own.",
    decide: sbessOrLmt,
  },
  {
    // Annex VII Part A points 2, 3 and 5: remaining power capability, remaining
    // round-trip efficiency and ohmic resistance, each owed "where possible".
    // Same subjects as the cluster above, but a best-effort duty must never
    // become a hard publish block, so the gate does not promote; it only marks
    // where the fields must NOT be filled (EV, non-stationary industrial).
    keys: [
      "remainingPowerCapability",
      "remainingRoundTripEfficiency",
      "currentInternalResistancePack",
    ],
    article: "Annex XIII 4(b) / Art. 14 / Annex VII Part A(2), (3), (5)",
    promotes: false,
    fixHint: SBESS_FIX_HINT,
    reason:
      "Remaining power capability, remaining round-trip efficiency and pack ohmic resistance (Annex VII Part A) are owed only where possible, and only for LMT batteries and stationary battery energy storage systems that have a battery management system (BMS), not EV or non-stationary industrial batteries.",
    decide: sbessOrLmt,
  },
  {
    // Annex XIII 4(b) / Art. 14 / Annex VII Part B: expected-lifetime
    // parameters — capacity throughput, energy throughput, and date of first
    // service entry — apply only to SBESS and LMT batteries (Annex VII Part B).
    // EV carries SOCE + the capacity-threshold gate instead; a plain industrial
    // battery that is not a stationary storage system does not owe this data.
    // The template already marks these notApplicable for EV via requiredBy;
    // the gate enforces that at the applicability-warning layer too.
    keys: ["capacityThroughput", "energyThroughput", "dateOfServiceEntry"],
    article: "Annex XIII 4(b) / Art. 14 / Annex VII Part B",
    fixHint: SBESS_FIX_HINT,
    reason:
      "Expected-lifetime parameters (Annex VII Part B) apply only to LMT batteries and stationary battery energy storage systems that have a battery management system (BMS).",
    decide: sbessOrLmt,
  },
  {
    // Phase 1 — rechargeable gate: 9 performance fields that derive from the
    // Art. 10(1) performance document, which only exists for rechargeable batteries.
    //
    // Category awareness: EV and LMT batteries are inherently rechargeable by
    // definition — no flag check is needed. The gate always returns "applies" for
    // those categories, matching the "required" entries in the template's requiredBy
    // map. For industrial_gt_2kwh the flag is decisive: an approved rechargeable=true
    // promotes the conditional template entry to a hard publish block; rechargeable=false
    // means the Art. 10(1) duty does not arise.
    //
    // Note: dynamicEnergyRoundTripEfficiency (DP 57) is "if applicable" for ALL three
    // categories and is NOT in this gate — it carries no requiredBy map at all.
    //
    // Legal basis:
    //   Annex XIII 1(j)  — expected lifetime, cycle data, performance-fade metrics
    //   Annex XIII 1(n)  — initial / 50%-cycle-life round-trip efficiency
    //   Art. 10(1)      — performance document for rechargeable industrial >2 kWh,
    //                      EV, and LMT batteries
    keys: [
      // Static performance (Annex XIII 1(j)/(n) / Art. 10(1))
      "initialEnergyRoundTripEfficiency",
      "roundTripEfficiencyAtHalfCycleLife",
      // Expected lifetime (Annex XIII 4(c) / Art. 10(1))
      "expectedLifetimeCycles",
      "expectedLifetimeYears",
      "expectedLifetimeReferenceConditions",
      // Performance test parameters (Art. 10(1))
      "cRateRelevantCycleLifeTest",
      // State-of-health performance metrics (Art. 10(1) / Annex XIII 4(b) partial)
      "internalResistanceIncrease",
      "capacityFade",
      "powerFade",
    ],
    article: "Annex XIII 1(j)/(n), Art. 10(1)",
    reason:
      "These performance fields come from the Art. 10(1) performance document (rechargeable industrial >2 kWh, EV, LMT). EV and LMT are inherently rechargeable; the flag governs industrial_gt_2kwh only.",
    decide: rechargeableOrEvLmt,
  },
  {
    // Annex XIII 4(a)(i/ii/iv): the dynamic rated capacity, power capability and
    // internal resistance, owed "when the battery is placed on the market and
    // when it is subject to changes in its status". At placing on the market
    // they are the passport's own Annex IV values (guidance DP 51: "Same as data
    // point 11"); these fields hold the re-measured values after a change in
    // status, so they never block a first publish. Same subjects as the gate
    // above, but non-promoting: it only marks where they must NOT be filled (a
    // non-rechargeable industrial battery). EV and LMT list them as required,
    // which is a gap there, never a block. EN 18223 has no member for them.
    // Note: 4(a)(iii) = dynamicEnergyRoundTripEfficiency is "if applicable" → not gated
    keys: ["dynamicRatedCapacity", "dynamicPowerCapability", "dynamicInternalResistance"],
    article: "Annex XIII 4(a)(i/ii/iv), Art. 10(1)",
    promotes: false,
    reason:
      "The dynamic performance values (Annex XIII 4(a)) apply to rechargeable batteries (industrial >2 kWh, EV, LMT). At placing on the market they equal the rated capacity, original power capability and initial internal resistance; these fields carry the values after a change in status.",
    decide: rechargeableOrEvLmt,
  },
  {
    // Annex XIII 4(d): use data (charging cycles, negative events, operating
    // conditions, state of charge). These fields apply to EV, LMT, and
    // industrial_gt_2kwh batteries, but ONLY once the battery is in service.
    // A passport is published before use; these fields can NEVER block
    // publishing. Once in service (in-service signal received), an empty
    // field is a compliance WARNING, not a hard block.
    //
    // `promotes: false` ensures this gate's "applies" verdict is NEVER
    // written into the applicabilityMap and therefore NEVER promotes the
    // template's `conditional` entry to a publish blocker.
    //
    // In-service signal (derived in readTriggers):
    //   • dynamicDataAsOf is set (measurements materialiser stamps it), OR
    //   • dateOfServiceEntry field has a non-empty value.
    keys: [...ANNEX_XIII_4D_KEYS],
    article: "Annex XIII 4(d)",
    reason:
      "Use data (Annex XIII 4(d)) applies once the battery is in service. Before the in-service signal these fields are not yet applicable — no warning, no publish block.",
    promotes: false,
    temporal: true,
    decide: (t: Triggers): Applicability => {
      // isInService is always set by readTriggers; treat absent as false (pre-service).
      if (t.isInService) return "applies";
      return "not_applicable";
    },
  },
];

/** Pre-computed map from field key → the gate governing it. */
const KEY_TO_GATE = new Map<string, FieldGate>();
for (const gate of BATTERY_FIELD_GATES) {
  for (const k of gate.keys) KEY_TO_GATE.set(k, gate);
}

/** Every field key under any gate (the conditional set). */
export const GATED_FIELD_KEYS: ReadonlySet<string> = new Set(KEY_TO_GATE.keys());

/**
 * Applicability for a single battery field key. Ungated keys are always
 * "applies". This is the granular accessor the editor uses per-field.
 * @param passport - the passport to evaluate
 * @param key - the field key
 * @returns the applicability of that field
 */
export function fieldApplicability(passport: Passport, key: string): Applicability {
  const gate = KEY_TO_GATE.get(key);
  if (!gate) return "applies";
  return gate.decide(readTriggers(passport, "battery"));
}

/**
 * Look up the gate metadata (article + reason) for a gated field key.
 * @param key - the field key
 * @returns the gate that governs the key, or undefined for an ungated field
 */
export function gateForKey(key: string): FieldGate | undefined {
  return KEY_TO_GATE.get(key);
}

/**
 * Date strings from which each category's passport obligations become mandatory.
 * Before these dates, any gate that carries `mandatoryFrom` returns "unknown"
 * (warning, no hard block). After, the gate's `decide()` result is used as-is.
 */
export const DETERGENTS_PASSPORT_MANDATORY_FROM = "2029-09-23";
export const TOYS_PASSPORT_MANDATORY_FROM = "2030-08-01";

// ─── Detergents gates (Reg (EU) 2026/405) ────────────────────────────────────
const DETERGENTS_FIELD_GATES: FieldGate[] = [
  {
    // Annex VI Part A(i): microorganisms list is required ONLY where micro-organisms
    // are intentionally added to the product. If no micro-organisms are added the
    // field does not apply. `microorganismsAdded` flag (owner-confirmed) resolves this.
    keys: ["microorganisms"],
    article: "Annex VI Part A(i) / Reg (EU) 2026/405",
    reason:
      "The list of micro-organisms is required only where micro-organisms are intentionally added to the detergent formulation.",
    mandatoryFrom: DETERGENTS_PASSPORT_MANDATORY_FROM,
    decide: (t: Triggers): Applicability => {
      if (t.microorganismsAdded === undefined) return "unknown";
      return t.microorganismsAdded ? "applies" : "not_applicable";
    },
  },
  {
    // Annex VI Part A(h): the full ingredients list for industrial/institutional
    // detergents is required UNLESS the manufacturer has provided a Safety Data Sheet
    // (SDS) for the product. When an SDS is provided the duty is discharged separately.
    keys: ["ingredients"],
    article: "Annex VI Part A(h) / Reg (EU) 2026/405",
    reason:
      "The full ingredients list for an industrial/institutional detergent is required in the passport unless a Safety Data Sheet covering that information has been provided separately.",
    mandatoryFrom: DETERGENTS_PASSPORT_MANDATORY_FROM,
    decide: (t: Triggers): Applicability => {
      if (t.sdsProvided === undefined) return "unknown";
      // SDS provided → the duty is discharged via SDS, not the passport.
      return t.sdsProvided ? "not_applicable" : "applies";
    },
  },
];

// ─── Toys gates (Reg (EU) 2025/2509) ─────────────────────────────────────────
const TOYS_FIELD_GATES: FieldGate[] = [
  {
    // Annex VI Part I(l): a list of fragrances to which the toy may expose users
    // is required only when those fragrances are listed under Annex II of
    // Regulation (EC) No 1223/2009 (cosmetics allergens). If no allergen-listed
    // fragrances are present the duty does not arise.
    keys: ["allergenicFragrances"],
    article: "Annex VI Part I(l) / Reg (EU) 2025/2509",
    reason:
      "A list of allergen-listed fragrances is required in the toy passport only when such fragrances are present in the toy.",
    mandatoryFrom: TOYS_PASSPORT_MANDATORY_FROM,
    decide: (t: Triggers): Applicability => {
      if (t.containsAllergenicFragrances === undefined) return "unknown";
      return t.containsAllergenicFragrances ? "applies" : "not_applicable";
    },
  },
  {
    // Annex VI Part I(h): a statement about which other Union acts apply to the
    // toy is required only where the toy also falls under one of the acts listed
    // in Annex XI to the Regulation, or under Directive 2011/65/EU (RoHS).
    keys: ["replacesDeclarationOfConformity"],
    article: "Annex VI Part I(h) / Reg (EU) 2025/2509",
    reason:
      "Information on compliance with other applicable Union acts (Annex XI / RoHS) is required only when the toy falls under one of those acts.",
    mandatoryFrom: TOYS_PASSPORT_MANDATORY_FROM,
    decide: (t: Triggers): Applicability => {
      if (t.alsoUnderOtherActs === undefined) return "unknown";
      return t.alsoUnderOtherActs ? "applies" : "not_applicable";
    },
  },
  {
    // Annex VI Part I(j): the notified-body certificate reference is required only
    // when a notified body was involved (i.e. the `notifiedBody` field is filled).
    // This is field-derived (no separate flag): an approved non-empty `notifiedBody`
    // → certificate reference applies; absent/empty → not_applicable.
    keys: ["notifiedBodyCertificateReference"],
    article: "Annex VI Part I(j) / Reg (EU) 2025/2509",
    reason:
      "The notified-body certificate reference is required only when a notified body was involved in the conformity assessment (indicated by the notifiedBody field being filled).",
    mandatoryFrom: TOYS_PASSPORT_MANDATORY_FROM,
    decide: (t: Triggers): Applicability => {
      // fieldPresent is optional in Triggers (backward compat); treat absent as false.
      const present = t.fieldPresent ? t.fieldPresent("notifiedBody") : false;
      if (present === undefined) return "unknown"; // pending_review → warn, no block
      return present ? "applies" : "not_applicable";
    },
  },
];

/**
 * CATEGORY_FIELD_GATES — generalised gate registry, keyed by template category.
 *
 * Phase 1: battery only. Phase 2: detergents and toys added.
 *
 * Callers that need to enumerate gates for a category use this registry.
 * The battery-specific `batteryFieldApplicability` is now a thin wrapper, defined in the
 * package entry point.
 */
export const CATEGORY_FIELD_GATES: Record<string, FieldGate[]> = {
  battery: BATTERY_FIELD_GATES,
  detergents: DETERGENTS_FIELD_GATES,
  toys: TOYS_FIELD_GATES,
};

/**
 * Compute the applicability map for all gated fields of any category.
 * Returns {} for categories with no gates (safe to iterate).
 *
 * Replaces the battery-only early return in `batteryFieldApplicability` with a
 * generic path: every category that has gates in CATEGORY_FIELD_GATES is handled,
 * everything else is a no-op. `batteryFieldApplicability` is kept as a
 * backward-compat alias.
 * @param passport - the passport to evaluate
 * @param category - the template category
 * @param now - optional reference date for `mandatoryFrom` enforcement. Defaults
 *   to the current wall clock. Callers should pass a fixed date in tests.
 *   When a gate's `mandatoryFrom` is in the future relative to `now`,
 *   ALL keys governed by that gate resolve to "unknown" (warning only,
 *   never a hard publish block) — keeping the provision from creating
 *   obligations before it legally applies.
 * @returns the applicability of each gated field key; empty for a category without gates
 */
export function categoryFieldApplicability(
  passport: Passport,
  category: string,
  now?: Date,
): Record<string, Applicability> {
  // Typed as possibly missing: the category is a free string, not a known key.
  const gatesByCategory: Readonly<Record<string, FieldGate[] | undefined>> = CATEGORY_FIELD_GATES;
  const gates = gatesByCategory[category];
  if (!gates || gates.length === 0) return {};
  const triggers = readTriggers(passport, category);
  const effectiveNow = now ?? new Date();
  const out: Record<string, Applicability> = {};
  for (const gate of gates) {
    // Date-gate: if the provision has not yet entered into force, return "unknown"
    // for every field in this gate — never a hard block before the law applies.
    if (gate.mandatoryFrom && effectiveNow < new Date(gate.mandatoryFrom)) {
      for (const k of gate.keys) out[k] = "unknown";
      continue;
    }
    const verdict = gate.decide(triggers);
    // A non-promoting gate never asserts a duty (see FieldGate.promotes).
    if (verdict === "applies" && gate.promotes === false) continue;
    for (const k of gate.keys) out[k] = verdict;
  }
  return out;
}
