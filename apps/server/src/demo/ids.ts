import { createHash } from "node:crypto";

/** Fixed for good: changing it changes every id of the demo company. */
const NAMESPACE = Buffer.from("0e7d5c1a4b2f4c6e9a3d8f1b6c2e7a50", "hex");

/**
 * The id of a demo record, from a readable key such as `contact/hotel-nusa-indah`. The same key gives the
 * same UUID on every build (specs/demo-company.spec.md §3.6), so a second build can recognise the first.
 */
export function demoId(key: string): string {
  const hash = createHash("sha1").update(NAMESPACE).update(key, "utf8").digest();
  const bytes = hash.subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
