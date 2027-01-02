import { createDecipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto";

/** The browser's side of a subscription, for tests: it makes the keys and reads what it is sent. */
export function newDevice(endpoint = `https://fcm.googleapis.com/fcm/send/${randomBytes(12).toString("hex")}`) {
  const pair = createECDH("prime256v1");
  const publicKey = pair.generateKeys();
  const auth = randomBytes(16);
  return {
    endpoint,
    /** What the page sends to `/push/devices`. */
    body: { endpoint, p256dh: publicKey.toString("base64url"), auth: auth.toString("base64url"), name: "iPhone, Safari" },
    read(message: Uint8Array): string {
      const bytes = Buffer.from(message);
      const [salt, sender, sealed] = [bytes.subarray(0, 16), bytes.subarray(21, 86), bytes.subarray(86)];
      const derive = (key: Buffer, from: Buffer, info: Buffer, length: number) => Buffer.from(hkdfSync("sha256", key, from, info, length));
      const secret = derive(pair.computeSecret(sender), auth, Buffer.concat([Buffer.from("WebPush: info\0"), publicKey, sender]), 32);
      const open = createDecipheriv("aes-128-gcm", derive(secret, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16), derive(secret, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
      open.setAuthTag(sealed.subarray(-16));
      const plain = Buffer.concat([open.update(sealed.subarray(0, -16)), open.final()]);
      if (plain.at(-1) !== 2) {
        throw new Error("Not the last record");
      }
      return plain.subarray(0, -1).toString("utf8");
    },
  };
}
export type TestDevice = ReturnType<typeof newDevice>;
