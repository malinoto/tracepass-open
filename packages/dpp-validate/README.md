<div align="center">
<a href="https://www.tracepass.eu"><img src="https://www.tracepass.eu/tracepass-logo.svg" alt="TracePass" height="72"></a>

# @tracepass/dpp-validate

**Evaluate an EU Digital Product Passport against its category field spec. Pure functions, no third-party runtime dependencies, 46 tests.**

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](../../LICENSE)
[![Dependencies](https://img.shields.io/badge/third--party%20runtime%20deps-0-success)](#)

Part of [**tracepass-open**](https://github.com/malinoto/tracepass-open) · Maintained by [TracePass](https://www.tracepass.eu)
</div>

---

Given a passport and the template for its product category, `evaluateCompliance` returns a
three-tier verdict with findings that cite the article of EU law each one rests on. It
reads no database, opens no socket, and consults no clock.

```bash
npm install @tracepass/dpp-validate @tracepass/dpp-schemas
```

```ts
import { evaluateCompliance } from "@tracepass/dpp-validate";

const result = evaluateCompliance(passport, batteryTemplate, "battery");

result.verdict;               // "compliant" | "compliant_with_warnings" | "incomplete"
result.critical;              // findings that block
result.warnings;              // findings that don't
result.conditionalCoverage;   // "evaluated" | "static-only"
result.checkedRules;          // ["static:required-fields", ..., "BAT-1", "CC-1"]
```

## Three tiers

**Static** — required fields are present and approved, required economic operators are
identified, values match their datatype, enum, pattern, and bounds.

**Conditional** — obligations that only fire under a condition. Battery carbon-footprint
fields apply only to rechargeable batteries; CE-marking coherence triggers when a
conformity status is recorded; a recorded substance of very high concern (SVHC) asks for
the SCIP notification or the substance names, as a warning. Six categories carry these
rules — battery, construction, electronics, furniture, steel and toys — plus one
cross-cutting rule for every category.

Some obligations start on a date. The battery passport is mandatory from 18 February 2027
(Regulation (EU) 2023/1542 Art. 77(1)), so a missing passport identifier is a warning
before that day and critical from it. The engine reads the date from an optional fourth
argument, which defaults to now; pass one to evaluate as of a given day:

```ts
evaluateCompliance(passport, batteryTemplate, "battery", new Date("2027-02-18"));
```

**Coverage** — the engine reports whether it evaluated conditionals at all. For the other
categories `conditionalCoverage` is `"static-only"`, so silence is never mistaken for
a compliance claim.

## It will not pass what it could not check

When the field that decides a conditional is absent, the result is an
`unverifiable_conditional` warning naming what could not be determined — never a quiet
pass:

```jsonc
{
  "type": "unverifiable_conditional",
  "ruleId": "BAT-1",
  "target": "batteryCategory",
  "article": "Art. 77(1)",
  "why": "Battery category isn't set, so battery-passport scope couldn't be evaluated.",
  "fix": "Set batteryCategory. Portable and SLI batteries are out of scope; LMT, EV and industrial >2 kWh require a battery passport."
}
```

The same principle governs the battery applicability gates: an unknown classifier shows
the dependent field and warns. A mis-classified battery must never silently lose a
legally-required field.

## Battery values that contradict each other (BAT-CONS)

Completeness is not quality: every field can be filled and still be impossible. For
batteries, BAT-CONS compares values tied by physics or by the Regulation's definitions,
and reports each contradiction as an `inconsistent_values` warning:
- rated energy vs nominal voltage × rated capacity;
- energy density vs energy ÷ weight;
- minimum < nominal < maximum voltage;
- each temperature range's minimum below its maximum;
- the nominal power that the Annex IV Part B(2) ratio implies, vs the maximum allowed
  power;
- in-service capacity, energy and power vs their original values;
- capacity fade vs remaining ÷ rated capacity;
- the recycled share vs its pre- and post-consumer parts (Art. 8(1));
- a physical quantity of exactly 0, such as a cell resistance;
- a GS1 identifier inside the passport that names another unit.

A Wh value entered as kWh gives one finding, not one per check built on it:

```ts
const passport = {
  fields: {
    nominalVoltage: { value: 355.2, status: "approved" },
    ratedCapacity: { value: 170, status: "approved" },
    batteryEnergyTotal: { value: 60380, status: "approved" }, // Wh entered as kWh
  },
};
CONDITIONAL_RULES.battery.find((r) => r.id === "BAT-CONS")?.run(passport, batteryTemplate);
// [{ type: "inconsistent_values", severity: "warning", target: "batteryEnergyTotal",
//    why: "… is 60380 kWh, but nominal voltage × rated capacity gives 60.38 kWh …" }]
```

These are warnings, never blocks: a datasheet can be right where an approximate
relation is not, and the person approving the value decides.

## Not legal advice

A `compliant` verdict means *this passport satisfies the rules encoded here* — not *this
product may be placed on the market*. Delegated acts are still landing. Verify against
[EUR-Lex](https://eur-lex.europa.eu).

## Battery identifier requirement (BAT-1)

The battery passport must carry a unique product identifier. Battery Regulation Art. 77(3)
names ISO/IEC 15459 "or their equivalent" until a delegated act replaces the reference with
EN 18219. Whether a self-issued scheme counts as equivalent is not settled, so BAT-1 points at
a 15459 identifier, the safe choice. A GS1 Digital Link URI satisfies it because GS1 is an
ISO/IEC 15459 issuing agency. The BAT-1
fix text in findings explains this:

```jsonc
{
  "fix": "Provide identifier — an ISO/IEC 15459 unique identifier, e.g. a GS1 Digital Link URI
          (Battery Regulation Art. 77(3) names ISO/IEC 15459 or an equivalent; a 15459
          identifier is the safe choice until a delegated act replaces the reference with
          EN 18219)."
}
```

Plain-language background on the rules encoded here:

- [Holding data is not compliance](https://www.tracepass.eu/regulatory/holding-data-is-not-compliance)
  — where DPP duties are actually discharged, and why the verdict is narrower than market placement.
- [Article 77 battery passport — Regulation (EU) 2023/1542](https://www.tracepass.eu/regulatory/battery-articles/article-77)
  — the article behind the battery checks and applicability gates.

## License

[Apache-2.0](../../LICENSE)
