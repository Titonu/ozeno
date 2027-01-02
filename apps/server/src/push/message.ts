import { createCipheriv, createECDH, createPrivateKey, ECDH, hkdfSync, randomBytes, sign } from "node:crypto";

/** A notification on the wire: encrypted for one device (RFC 8291) and signed with this install's key (VAPID, RFC 8292). */

const CURVE = "prime256v1";
const RECORD_SIZE = 4096;
/** One record holds the text, one byte that ends it and the 16 bytes of the seal. */
const MAX_TEXT_BYTES = RECORD_SIZE - 17;
const TOKEN_SECONDS = 12 * 60 * 60;

/** An uncompressed point of 65 bytes, and a number of 32. */
export interface KeyPair {
  readonly publicKey: Buffer;
  readonly privateKey: Buffer;
}

/** A device's own public key and secret, as its browser gave them. */
export interface DeviceKeys {
  readonly p256dh: Buffer;
  readonly auth: Buffer;
}

export function newKeyPair(): KeyPair {
  const pair = createECDH(CURVE);
  const publicKey = pair.generateKeys();
  // Node leaves leading zeros out.
  const secret = pair.getPrivateKey();
  return { publicKey, privateKey: Buffer.concat([Buffer.alloc(32 - secret.length), secret]) };
}

/** Whether these bytes are a point on the curve, written out in full. */
export function isPublicKey(bytes: Buffer): boolean {
  if (bytes.length !== 65 || bytes[0] !== 4) {
    return false;
  }
  try {
    ECDH.convertKey(bytes, CURVE);
    return true;
  } catch {
    return false;
  }
}

/** `salt` and `sender` are new for every message. Only the test of the RFC's own example gives them. */
export function encrypt(text: string, device: DeviceKeys, salt: Buffer = randomBytes(16), sender: KeyPair = newKeyPair()): Buffer {
  const plain = Buffer.from(text, "utf8");
  if (plain.length > MAX_TEXT_BYTES) {
    throw new RangeError("The notification is too long");
  }
  const ecdh = createECDH(CURVE);
  ecdh.setPrivateKey(sender.privateKey);
  const shared = ecdh.computeSecret(device.p256dh);
  const derive = (key: Buffer, from: Buffer, info: Buffer, length: number) => Buffer.from(hkdfSync("sha256", key, from, info, length));

  const secret = derive(shared, device.auth, Buffer.concat([Buffer.from("WebPush: info\0"), device.p256dh, sender.publicKey]), 32);
  const key = derive(secret, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = derive(secret, salt, Buffer.from("Content-Encoding: nonce\0"), 12);

  const header = Buffer.alloc(21);
  salt.copy(header);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(sender.publicKey.length, 20);
  const cipher = createCipheriv("aes-128-gcm", key, nonce);
  // 2 marks the last record.
  return Buffer.concat([header, sender.publicKey, cipher.update(plain), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag()]);
}

/** The `Authorization` of a request to one push service. `contact` is a `mailto:` or `https:` address. */
export function authorization(endpoint: URL, contact: string, key: KeyPair, nowMs: number): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signed = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: endpoint.origin, exp: Math.floor(nowMs / 1000) + TOKEN_SECONDS, sub: contact })}`;
  const privateKey = createPrivateKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      x: key.publicKey.subarray(1, 33).toString("base64url"),
      y: key.publicKey.subarray(33).toString("base64url"),
      d: key.privateKey.toString("base64url"),
    },
  });
  const signature = sign("sha256", Buffer.from(signed), { key: privateKey, dsaEncoding: "ieee-p1363" });
  return `vapid t=${signed}.${signature.toString("base64url")}, k=${key.publicKey.toString("base64url")}`;
}
