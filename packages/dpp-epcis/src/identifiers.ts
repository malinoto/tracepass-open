/**
 * EPC and location identifier construction for EPCIS events.
 *
 * EPCIS events identify objects ("what") and places ("where") with
 * URIs. TracePass already mints GS1 Digital Link URIs for products
 * and validates GLNs for parties — this module turns those into the
 * identifier forms EPCIS events expect.
 *
 * Identifier choices (per EPCIS 2.0, which accepts both URN and
 * Digital Link / constrained-URI forms):
 *   - Object identity ("what") — we emit the GS1 Digital Link URI
 *     for the product. EPCIS 2.0 explicitly supports Digital Link
 *     URIs as EPCs, and it keeps the EPCIS document consistent with
 *     the identifier already printed on the passport's QR.
 *   - Location identity ("where") — we emit the GS1 SGLN-style
 *     Digital Link URI `https://id.gs1.org/414/<gln>` for a party's
 *     GLN. `414` is the GS1 Application Identifier for a physical
 *     location / party.
 *
 * Pure — no IO. Unit-tested in tests/epcis/identifiers.test.ts.
 */

import { validateGln } from "@tracepass/gs1-utils";
import { uuidV5 } from "./uuid.js";

/**
 * GS1 canonical resolver host. Location URIs are minted against
 * `id.gs1.org` (not our resolver) because a GLN is globally owned by
 * the party, not by TracePass — an EPCIS consumer resolving the
 * location should reach GS1's canonical resolver, not ours.
 */
const GS1_CANONICAL_HOST = "https://id.gs1.org";

/** GS1 Application Identifier for a physical location (SGLN). */
const AI_LOCATION = "414";

/** GS1 Application Identifier for an economic operator / party (PGLN). */
const AI_PARTY = "417";

/**
 * Build the EPC URI ("what") for a passport. We use the passport's
 * already-minted Digital Link URI verbatim — it is the stable object
 * identifier the rest of the platform (schema.org JSON-LD, tenant
 * export, QR) also uses, so the EPCIS document agrees with them.
 *
 * Returns null when the passport has no Digital Link URI (should not
 * happen for a published passport, but the builder must not throw).
 * @param digitalLinkUri - the passport's Digital Link URI
 * @returns the URI to use as the event's EPC, or null when there is none
 */
export function passportEpc(digitalLinkUri: string | undefined | null): string | null {
  if (typeof digitalLinkUri !== "string" || digitalLinkUri.length === 0) {
    return null;
  }
  return digitalLinkUri;
}

/**
 * Build a location URI ("where") from a 13-digit GLN. Returns the
 * GS1-canonical `id.gs1.org/414/<gln>` Digital Link form.
 *
 * Returns null when the GLN is absent or fails the mod-10 check —
 * an invalid GLN must not produce a malformed location URI. The
 * caller omits the readPoint/bizLocation rather than emitting a
 * broken one.
 * @param gln - a 13-digit GLN
 * @returns the `id.gs1.org/414/<gln>` URI, or null when the GLN is absent or invalid
 */
export function locationUri(gln: string | undefined | null): string | null {
  if (typeof gln !== "string") return null;
  if (!validateGln(gln)) return null;
  return `${GS1_CANONICAL_HOST}/${AI_LOCATION}/${gln}`;
}

/**
 * Build the `id` object EPCIS uses for a readPoint / bizLocation:
 * `{ id: "<uri>" }`. Returns null when the GLN is missing or invalid
 * so the event builder can cleanly omit the key.
 * @param gln - a 13-digit GLN
 * @returns the `{ id }` reference, or null when the GLN is absent or invalid
 */
export function locationRef(gln: string | undefined | null): { id: string } | null {
  const uri = locationUri(gln);
  return uri ? { id: uri } : null;
}

/**
 * Build a GS1 PGLN URI for an economic operator's GLN using AI 417.
 *
 * AI 414 identifies a physical location; AI 417 identifies the party
 * that owns or operates it. Use this alongside {@link locationUri} when
 * the event needs to name the operator separately from the physical site —
 * e.g. in a `sourceList` / `destinationList` entry.
 *
 * Returns null when the GLN is absent or fails the mod-10 check — an
 * invalid GLN must not produce a malformed party URI.
 * @param gln - the operator's 13-digit GLN
 * @returns the party URI built with AI 417, or null when the GLN is absent or invalid
 */
export function partyUri(gln: string | undefined | null): string | null {
  if (typeof gln !== "string") return null;
  if (!validateGln(gln)) return null;
  return `${GS1_CANONICAL_HOST}/${AI_PARTY}/${gln}`;
}

/**
 * The namespace of every ID TracePass mints for EPCIS events: the name-based
 * UUID (v5) of the DNS name `epcis.tracepass.eu` in the RFC 9562 DNS namespace.
 * It is fixed forever. Changing it changes every event ID and transformation ID
 * ever exported, so integrators that dedupe on them would see all events as new.
 */
export const EPCIS_ID_NAMESPACE = "c6b8cb97-c856-584a-84be-83bb6573c63a";

/**
 * Build an EPCIS `eventID` URI for one of our exported events. EPCIS
 * 2.0 events carry an optional stable `eventID`; making it stable and
 * deterministic means re-exporting the same passport produces the
 * same event IDs (idempotent consumers can dedupe).
 *
 * Shape: `urn:uuid:` plus a name-based UUID (v5) over
 * `<passportId>:<discriminator>` in {@link EPCIS_ID_NAMESPACE}. CBV 2.0 §8.9
 * allows only a `urn:uuid:` or an `ni:///` URI as an event ID; GS1's SHACL
 * shapes refuse anything else. The discriminator is the source collection plus
 * its row id, or a synthetic index for inline supplyChainEvents.
 * @param passportId - the passport id
 * @param discriminator - a value that tells this event apart within the passport
 * @returns the `urn:uuid:` event ID
 */
export function buildEventId(passportId: string, discriminator: string): string {
  const safe = discriminator.replace(/[^a-zA-Z0-9._-]/g, "-");
  return `urn:uuid:${uuidV5(EPCIS_ID_NAMESPACE, `${passportId}:${safe}`)}`;
}

/**
 * Build the `transformationID` of a TransformationEvent: the same v5 scheme as
 * {@link buildEventId} over `<passportId>:transformation:<discriminator>`. EPCIS
 * 2.0 requires a TransformationEvent to carry an input list, an output list, or
 * a `transformationID`; ours knows only its output, so the ID ties the event to
 * its transformation (steps of one passport never share one).
 * @param passportId - the passport id
 * @param discriminator - a value that tells this transformation apart within the passport
 * @returns the `urn:uuid:` transformation ID
 */
export function buildTransformationId(passportId: string, discriminator: string): string {
  const safe = discriminator.replace(/[^a-zA-Z0-9._-]/g, "-");
  return `urn:uuid:${uuidV5(EPCIS_ID_NAMESPACE, `${passportId}:transformation:${safe}`)}`;
}
