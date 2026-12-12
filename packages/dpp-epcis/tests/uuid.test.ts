import { createHash } from "node:crypto";
import { describe, it, expect } from "vitest";
import { uuidV5 } from "../src/uuid.js";

const NS_DNS = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";

/**
 * Reference implementation: RFC 9562 §5.5 over `node:crypto`.
 * @param namespace - the namespace UUID
 * @param name - the name to hash
 * @returns the expected UUID
 */
function reference(namespace: string, name: string): string {
  const d = createHash("sha1")
    .update(Buffer.concat([Buffer.from(namespace.replace(/-/g, ""), "hex"), Buffer.from(name)]))
    .digest()
    .subarray(0, 16);
  d[6] = ((d[6] ?? 0) & 0x0f) | 0x50;
  d[8] = ((d[8] ?? 0) & 0x3f) | 0x80;
  const h = d.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

describe("uuidV5", () => {
  it("matches the Python-documented vector (uuid.uuid5 of python.org in the DNS namespace)", () => {
    expect(uuidV5(NS_DNS, "python.org")).toBe("886313e1-3b8a-5372-9b90-0c9aee199e5d");
  });

  it("matches node:crypto for names around the SHA-1 block boundaries", () => {
    for (const length of [0, 1, 39, 40, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 1000]) {
      const name = "a".repeat(length);
      expect(uuidV5(NS_DNS, name), `length ${String(length)}`).toBe(reference(NS_DNS, name));
    }
  });

  it("hashes non-ASCII names as UTF-8", () => {
    for (const name of ["Ж", "straße", "日本語", "x\u{1F600}y"]) {
      expect(uuidV5(NS_DNS, name), name).toBe(reference(NS_DNS, name));
    }
  });

  it("refuses a namespace that is not a UUID", () => {
    expect(() => uuidV5("not-a-uuid", "x")).toThrow(/not a UUID/);
  });
});
