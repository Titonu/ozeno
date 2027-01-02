import { isIP } from "node:net";

/**
 * Whose request this is, for the sign-in limits (specs/assurance.spec.md §6) and the limits of the public
 * demo site (specs/demo-site.spec.md §9). The address is the connection's own. `X-Forwarded-For` is read
 * only as far as the count of trusted proxies allows, from the right, so a caller cannot choose their own.
 */

/** Every caller whose address cannot be read shares this one. */
export const UNKNOWN_ADDRESS = "unknown";

function groupsOf(address: string): readonly string[] | undefined {
  const [head = "", tail, ...rest] = address.split("::");
  if (rest.length > 0) {
    return undefined;
  }
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  // A dotted quad at the end stands for two groups.
  const last = right.at(-1) ?? left.at(-1) ?? "";
  if (last.includes(".")) {
    const bytes = last.split(".").map((part) => Number.parseInt(part, 10));
    const pair = [((bytes[0]! << 8) | bytes[1]!).toString(16), ((bytes[2]! << 8) | bytes[3]!).toString(16)];
    (right.length > 0 ? right : left).splice(-1, 1, ...pair);
  }
  const missing = 8 - left.length - right.length;
  if (tail === undefined ? missing !== 0 : missing < 1) {
    return undefined;
  }
  return [...left, ...Array.from({ length: tail === undefined ? 0 : missing }, () => "0"), ...right].map((group) => Number.parseInt(group, 16).toString(16));
}

/**
 * One name for each caller: an IPv4 address as it is, an IPv6 address by its first 64 bits, and an IPv4
 * address written as IPv6 (`::ffff:1.2.3.4`) as that IPv4 address.
 */
export function addressKey(raw: string | undefined): string {
  const address = (raw ?? "").trim().replace(/^\[|\]$/g, "").replace(/%.*$/, "").toLowerCase();
  const kind = isIP(address);
  if (kind === 4) {
    return address;
  }
  if (kind !== 6) {
    return UNKNOWN_ADDRESS;
  }
  const groups = groupsOf(address);
  if (groups === undefined) {
    return UNKNOWN_ADDRESS;
  }
  if (groups.slice(0, 5).every((group) => group === "0") && groups[5] === "ffff") {
    const [high, low] = [Number.parseInt(groups[6]!, 16), Number.parseInt(groups[7]!, 16)];
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  return `${groups.slice(0, 4).join(":")}::/64`;
}

/**
 * The caller's address. With `trusted` proxies in front, the chain is what they wrote followed by the
 * connection's own address, and the caller is the entry `trusted` places from its end. Anything left of
 * that was written by the caller and is not believed.
 */
export function clientAddress(connection: string | undefined, forwardedFor: string | undefined, trusted: number): string {
  if (trusted <= 0) {
    return addressKey(connection);
  }
  const written = (forwardedFor ?? "").split(",").map((part) => part.trim()).filter((part) => part.length > 0);
  const chain = [...written, connection];
  // A proxy that wrote nothing leaves the chain short: the nearest address known is then the caller.
  return addressKey(chain[Math.max(0, chain.length - 1 - trusted)]);
}
