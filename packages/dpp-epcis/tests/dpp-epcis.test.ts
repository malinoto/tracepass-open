import { createHash } from "node:crypto";
import { describe, it, expect } from "vitest";
import type { SupplierReportedEvent, SupplyChainEventInput } from "../src/index.js";
import {
  buildCommissioningEvent,
  buildEventId,
  buildTransformationId,
  EPCIS_ID_NAMESPACE,
  validateEpcisEvent,
  buildSupplierObjectEvent,
  buildTransformationEvent,
  mapEventTypeToBizStep,
  normalizeStepToken,
  validateEpcisDocument,
  CBV_BIZSTEP_URI,
  CBV_SOURCE_DEST_TYPE_URI,
  EPCIS_CONTEXT_URL,
  partyUri,
} from "../src/index.js";

// A well-formed EPCIS 2.0 document wrapper around one or more events.
function epcisDocument(events: unknown[]): Record<string, unknown> {
  return {
    "@context": EPCIS_CONTEXT_URL,
    type: "EPCISDocument",
    schemaVersion: "2.0",
    creationDate: "2026-07-19T10:00:00Z",
    epcisBody: { eventList: events },
  };
}

/**
 * The name-based UUID (v5) of a name in a namespace, computed with `node:crypto`
 * as an oracle independent of the package's own SHA-1.
 * @param namespace - the namespace UUID
 * @param name - the name to hash
 * @returns the lower-case UUID
 */
function v5(namespace: string, name: string): string {
  const d = createHash("sha1")
    .update(Buffer.concat([Buffer.from(namespace.replace(/-/g, ""), "hex"), Buffer.from(name)]))
    .digest()
    .subarray(0, 16);
  d[6] = ((d[6] ?? 0) & 0x0f) | 0x50;
  d[8] = ((d[8] ?? 0) & 0x3f) | 0x80;
  const h = d.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

describe("event ids", () => {
  it("is a urn:uuid: v5 UUID, the only form besides ni:/// that CBV 8.9 allows", () => {
    expect(buildEventId("p-123", "commissioning")).toMatch(
      /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it("is the v5 UUID of `<passportId>:<discriminator>` in the documented namespace", () => {
    expect(buildEventId("p-123", "commissioning")).toBe(
      `urn:uuid:${v5(EPCIS_ID_NAMESPACE, "p-123:commissioning")}`,
    );
  });

  it("sanitizes unsafe characters in the discriminator before hashing", () => {
    expect(buildEventId("p-123", "supplier report #1")).toBe(
      `urn:uuid:${v5(EPCIS_ID_NAMESPACE, "p-123:supplier-report--1")}`,
    );
  });

  it("is deterministic, and differs per passport and discriminator", () => {
    expect(buildEventId("p1", "sce-2")).toBe(buildEventId("p1", "sce-2"));
    expect(buildEventId("p1", "sce-2")).not.toBe(buildEventId("p2", "sce-2"));
    expect(buildEventId("p1", "sce-2")).not.toBe(buildEventId("p1", "sce-3"));
  });

  it("keeps the namespace fixed: the v5 of epcis.tracepass.eu in the DNS namespace", () => {
    expect(EPCIS_ID_NAMESPACE).toBe(
      v5("6ba7b810-9dad-11d1-80b4-00c04fd430c8", "epcis.tracepass.eu"),
    );
  });

  it("gives the same id as the platform for the same passport and discriminator", () => {
    // Pinned in tracepass-platform tests/epcis/identifiers.test.ts too; a copy that drifts breaks both.
    expect(buildEventId("6650aa000000000000000001", "commissioning")).toBe(
      "urn:uuid:b8ed7545-645e-5be0-9d5a-6b9163f2e117",
    );
  });

  it("matches node:crypto for ids over non-ASCII and block-boundary passport ids", () => {
    for (const passportId of [
      "Ж",
      "x".repeat(55),
      "x".repeat(56),
      "x".repeat(64),
      "x".repeat(200),
    ]) {
      expect(buildEventId(passportId, "c")).toBe(
        `urn:uuid:${v5(EPCIS_ID_NAMESPACE, `${passportId}:c`)}`,
      );
    }
  });

  it("builds a transformationID over `<passportId>:transformation:<discriminator>`", () => {
    expect(buildTransformationId("p-1", "sce-0")).toBe(
      `urn:uuid:${v5(EPCIS_ID_NAMESPACE, "p-1:transformation:sce-0")}`,
    );
    expect(buildTransformationId("p-1", "sce-0")).not.toBe(buildEventId("p-1", "sce-0"));
  });
});

describe("buildCommissioningEvent", () => {
  it("builds an ObjectEvent with the CBV commissioning bizStep", () => {
    const ev =
      buildCommissioningEvent("2026-07-19T10:00:00Z", "urn:epc:id:sgtin:demo", "p-123") ??
      expect.unreachable("no event built");

    expect(ev).not.toBeNull();
    expect(ev.type).toBe("ObjectEvent");
    expect(ev.action).toBe("ADD");
    expect(ev.eventID).toBe(buildEventId("p-123", "commissioning"));
    expect(ev.bizStep).toBe(CBV_BIZSTEP_URI.commissioning);
    expect(ev.epcList).toEqual(["urn:epc:id:sgtin:demo"]);
    // no GLNs passed → no bizLocation, no destinationList
    expect(ev.bizLocation).toBeUndefined();
    expect(ev.destinationList).toBeUndefined();
  });

  it("adds a bizLocation when a facilityGln is supplied", () => {
    const ev =
      buildCommissioningEvent("2026-07-19T10:00:00Z", "urn:epc:id:sgtin:demo", "p-123", {
        facilityGln: "5412345000013",
      }) ?? expect.unreachable("no event built");
    expect(ev.bizLocation).toBeDefined();
    // no operatorGln → no destinationList
    expect(ev.destinationList).toBeUndefined();
  });

  it("adds a destinationList owning_party entry when operatorGln is supplied", () => {
    const ev =
      buildCommissioningEvent("2026-07-19T10:00:00Z", "urn:epc:id:sgtin:demo", "p-123", {
        facilityGln: "5412345000013",
        operatorGln: "5412345000013",
      }) ?? expect.unreachable("no event built");
    expect(ev.bizLocation).toBeDefined();
    expect(ev.destinationList).toBeDefined();
    const dest = ev.destinationList as Array<Record<string, string>>;
    expect(dest).toHaveLength(1);
    expect(dest[0]?.type).toBe(CBV_SOURCE_DEST_TYPE_URI.owning_party);
    expect(dest[0]?.destination).toContain("id.gs1.org/417/");
  });

  it("returns null when the timestamp is missing", () => {
    expect(buildCommissioningEvent(null, "urn:epc:id:sgtin:demo", "p-123")).toBeNull();
  });
});

describe("partyUri", () => {
  it("builds an AI 417 PGLN URI for a valid GLN", () => {
    expect(partyUri("5412345000013")).toBe("https://id.gs1.org/417/5412345000013");
  });

  it("returns null for an invalid GLN", () => {
    expect(partyUri("5412345000014")).toBeNull();
    expect(partyUri(null)).toBeNull();
    expect(partyUri(undefined)).toBeNull();
  });
});

describe("CBV bizStep mapping", () => {
  it("normalizes free-text step tokens", () => {
    expect(normalizeStepToken("  Shipping ")).toBe("shipping");
    expect(normalizeStepToken("hot-rolling")).toBe("hot_rolling");
  });

  it("maps a standard CBV step to a ref.gs1.org URI marked standard", () => {
    const m = mapEventTypeToBizStep("shipping");
    expect(m.standard).toBe(true);
    expect(m.bizStep).toBe(CBV_BIZSTEP_URI.shipping);
  });

  it("mints a stable tracepass extension URI for a non-CBV step", () => {
    const m = mapEventTypeToBizStep("hot rolling");
    expect(m.standard).toBe(false);
    expect(m.bizStep).toContain("tracepass.eu/voc/");
    expect(m.bizStep).toContain("hot_rolling");
  });
});

describe("validateEpcisDocument", () => {
  it("accepts a well-formed EPCIS 2.0 document", () => {
    const ev = buildCommissioningEvent("2026-07-19T10:00:00Z", "urn:epc:id:sgtin:demo", "p-123");
    const result = validateEpcisDocument(epcisDocument([ev]));
    expect(result.valid).toBe(true);
    expect(result.issues).toHaveLength(0);
  });

  it("flags a missing schemaVersion", () => {
    const doc = epcisDocument([]);
    delete doc.schemaVersion;
    const result = validateEpcisDocument(doc);
    expect(result.valid).toBe(false);
    expect(result.issues.some((i) => i.path === "$.schemaVersion")).toBe(true);
  });

  it("flags the wrong document type", () => {
    const doc = epcisDocument([]);
    doc.type = "NotADocument";
    const result = validateEpcisDocument(doc);
    expect(result.valid).toBe(false);
    expect(result.issues.some((i) => i.path === "$.type")).toBe(true);
  });

  it("rejects a non-object entirely", () => {
    expect(validateEpcisDocument("nope").valid).toBe(false);
    expect(validateEpcisDocument(null).valid).toBe(false);
  });

  it("flags a non-array eventList", () => {
    const doc = epcisDocument([]);
    (doc.epcisBody as Record<string, unknown>).eventList = "not-an-array";
    const result = validateEpcisDocument(doc);
    expect(result.valid).toBe(false);
    expect(result.issues.some((i) => i.path === "$.epcisBody.eventList")).toBe(true);
  });
});

describe("validateEpcisDocument issue messages", () => {
  it("shows an object-valued bizStep as JSON, not [object Object]", () => {
    const ev = buildCommissioningEvent("2026-07-19T10:00:00Z", "urn:epc:id:sgtin:demo", "p-123");
    const result = validateEpcisDocument(epcisDocument([{ ...ev, bizStep: { a: 1 } }]));
    const issue =
      result.issues.find((i) => i.path.endsWith(".bizStep")) ??
      expect.unreachable("no bizStep issue was reported");
    expect(issue.message).toContain('bizStep "{"a":1}"');
  });

  it("shows an object-valued disposition as JSON, not [object Object]", () => {
    const ev = buildCommissioningEvent("2026-07-19T10:00:00Z", "urn:epc:id:sgtin:demo", "p-123");
    const result = validateEpcisDocument(epcisDocument([{ ...ev, disposition: ["x"] }]));
    const issue =
      result.issues.find((i) => i.path.endsWith(".disposition")) ??
      expect.unreachable("no disposition issue was reported");
    expect(issue.message).toContain('disposition "["x"]"');
  });
});

describe("event builders tolerate input that ignores the types", () => {
  it("buildSupplierObjectEvent maps a missing or non-string eventType to the unspecified step", () => {
    const missing = JSON.parse(
      '{"timestamp":"2026-07-19T10:00:00Z"}',
    ) as unknown as SupplierReportedEvent;
    const numeric = JSON.parse(
      '{"eventType":42,"timestamp":"2026-07-19T10:00:00Z"}',
    ) as unknown as SupplierReportedEvent;
    for (const report of [missing, numeric]) {
      const ev =
        buildSupplierObjectEvent(report, "urn:epc:id:sgtin:demo", "p-1", 0) ??
        expect.unreachable("no event built");
      expect(ev.bizStep).toBe(mapEventTypeToBizStep("").bizStep);
    }
  });

  it("buildTransformationEvent mints an id when epcisEventId is null, empty or absent", () => {
    const t = '"timestamp":"2026-07-19T10:00:00Z"';
    for (const raw of [`{"epcisEventId":null,${t}}`, `{"epcisEventId":"",${t}}`, `{${t}}`]) {
      const entry = JSON.parse(raw) as unknown as SupplyChainEventInput;
      const ev =
        buildTransformationEvent(entry, "urn:epc:id:sgtin:demo", "p-1", 3) ??
        expect.unreachable("no event built");
      expect(ev.eventID).toBe(buildEventId("p-1", "sce-3"));
    }
  });

  it("buildTransformationEvent reuses a supplied epcisEventId", () => {
    const ev =
      buildTransformationEvent(
        { timestamp: "2026-07-19T10:00:00Z", epcisEventId: "urn:x:1" },
        "urn:epc:id:sgtin:demo",
        "p-1",
        3,
      ) ?? expect.unreachable("no event built");
    expect(ev.eventID).toBe("urn:x:1");
  });
});

describe("buildTransformationEvent carries a transformationID", () => {
  it("is set, per step, so an output-only event is valid EPCIS 2.0", () => {
    const entry: SupplyChainEventInput = {
      timestamp: "2026-07-19T10:00:00Z",
      eventType: "smelting",
    };
    const a =
      buildTransformationEvent(entry, "urn:epc:id:sgtin:demo", "p-1", 0) ??
      expect.unreachable("no event");
    const b =
      buildTransformationEvent(entry, "urn:epc:id:sgtin:demo", "p-1", 1) ??
      expect.unreachable("no event");
    expect(a.transformationID).toBe(buildTransformationId("p-1", "sce-0"));
    expect(b.transformationID).toBe(buildTransformationId("p-1", "sce-1"));
    expect(a.transformationID).not.toBe(b.transformationID);
  });
});

describe("objects an event may be about (GS1 EPCIS 2.0 JSON Schema)", () => {
  const base = { eventTime: "2026-03-01T00:00:00.000Z", eventTimeZoneOffset: "+00:00" };
  const qty = [{ epcClass: "https://id.gs1.org/01/09506000134352", quantity: 3 }];
  const readPoint = { id: "https://id.gs1.org/414/9506000134376" };
  const sensors = [{ sensorReport: [{ type: "gs1:MeasurementType-Temperature", value: 4 }] }];
  const issues = (event: Record<string, unknown>) =>
    validateEpcisDocument(epcisDocument([event])).issues;

  it("accepts quantity-only events of every type that has a quantity list", () => {
    expect(issues({ ...base, type: "ObjectEvent", action: "OBSERVE", quantityList: qty })).toEqual(
      [],
    );
    expect(
      issues({ ...base, type: "AggregationEvent", action: "ADD", childQuantityList: qty }),
    ).toEqual([]);
    expect(
      issues({
        ...base,
        type: "TransformationEvent",
        inputQuantityList: qty,
        outputQuantityList: qty,
      }),
    ).toEqual([]);
  });

  it("accepts an ObjectEvent with an empty epcList, and a sensor-only ObjectEvent with a readPoint", () => {
    expect(
      issues({
        ...base,
        type: "ObjectEvent",
        action: "OBSERVE",
        epcList: [],
        readPoint,
        sensorElementList: sensors,
      }),
    ).toEqual([]);
    expect(
      issues({
        ...base,
        type: "ObjectEvent",
        action: "OBSERVE",
        readPoint,
        sensorElementList: sensors,
      }),
    ).toEqual([]);
  });

  it("accepts an Aggregation DELETE with no children", () => {
    expect(issues({ ...base, type: "AggregationEvent", action: "DELETE" })).toEqual([]);
  });

  it("still refuses an event about nothing, and an empty quantity list", () => {
    expect(issues({ ...base, type: "ObjectEvent", action: "ADD" })).not.toEqual([]);
    expect(issues({ ...base, type: "ObjectEvent", action: "ADD", quantityList: [] })).not.toEqual(
      [],
    );
    expect(issues({ ...base, type: "AggregationEvent", action: "ADD" })).not.toEqual([]);
  });

  it("validateEpcisEvent roots issues at the given path", () => {
    const found = validateEpcisEvent({ type: "ObjectEvent" }, "eventList[5]");
    expect(found.length).toBeGreaterThan(0);
    expect(found.every((i) => i.path.startsWith("eventList[5]"))).toBe(true);
  });
});
