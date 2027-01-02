import { createPublicKey, randomBytes, verify } from "node:crypto";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { pushEndpoint } from "../src/push/endpoint.js";
import { authorization, encrypt, isPublicKey, newKeyPair } from "../src/push/message.js";
import { pushContact, PushSettingError } from "../src/push/settings.js";
import { newDevice } from "./push-device.js";

const bytes = (text: string) => Buffer.from(text, "base64url");

describe("I-PHONE-06: the message and its signature", () => {
  it("equals the worked example of RFC 8291, section 5", () => {
    const message = encrypt(
      "When I grow up, I want to be a watermelon",
      { p256dh: bytes("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"), auth: bytes("BTBZMqHH6r4Tts7J_aSIgg") },
      bytes("DGv6ra1nlYgDCS1FRnbzlw"),
      { publicKey: bytes("BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8"), privateKey: bytes("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw") },
    );
    expect(message.toString("base64url")).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });

  it("is read by the device it is for, and is never the same twice", () => {
    const device = newDevice();
    const keys = { p256dh: bytes(device.body.p256dh), auth: bytes(device.body.auth) };
    fc.assert(fc.property(fc.string({ unit: "grapheme", maxLength: 300 }), (text) => device.read(encrypt(text, keys)) === text), { numRuns: 50 });
    expect(encrypt("same", keys)).not.toEqual(encrypt("same", keys));
    expect(() => encrypt("x".repeat(4_080), keys)).toThrow(RangeError);
  });

  it("is signed for the origin of the push service, for less than 24 hours", () => {
    const key = newKeyPair();
    const now = Date.UTC(2027, 0, 2);
    const header = authorization(new URL("https://web.push.apple.com/abc?d=e"), "mailto:admin@example.com", key, now);
    const [, head = "", claims = "", signature = "", sent] = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header) ?? [];
    expect(sent).toBe(key.publicKey.toString("base64url"));
    expect(JSON.parse(bytes(head).toString())).toEqual({ typ: "JWT", alg: "ES256" });
    const { aud, exp, sub, ...rest } = JSON.parse(bytes(claims).toString()) as { aud: string; exp: number; sub: string };
    expect([aud, sub, rest]).toEqual(["https://web.push.apple.com", "mailto:admin@example.com", {}]);
    expect(exp).toBeGreaterThan(now / 1000);
    expect(exp).toBeLessThan(now / 1000 + 24 * 60 * 60);
    const publicKey = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: key.publicKey.subarray(1, 33).toString("base64url"), y: key.publicKey.subarray(33).toString("base64url") } });
    const check = (text: string) => verify("sha256", Buffer.from(text), { key: publicKey, dsaEncoding: "ieee-p1363" }, bytes(signature));
    expect([check(`${head}.${claims}`), check(`${head}.${claims}x`)]).toEqual([true, false]);
  });

  it("makes whole keys, and takes only points on the curve", () => {
    for (let i = 0; i < 600; i++) {
      const { publicKey, privateKey } = newKeyPair();
      expect([publicKey.length, privateKey.length, isPublicKey(publicKey)]).toEqual([65, 32, true]);
    }
    const off = Buffer.from(newKeyPair().publicKey);
    off[64] = (off[64] ?? 0) ^ 1;
    expect([isPublicKey(off), isPublicKey(Buffer.concat([Buffer.from([4]), randomBytes(63)])), isPublicKey(Buffer.alloc(65))]).toEqual([false, false, false]);
  });
});

describe("I-PHONE-05: which addresses are sent to", () => {
  it.each([
    "https://fcm.googleapis.com/fcm/send/abc:def",
    "https://web.push.apple.com/QGt",
    "https://updates.push.services.mozilla.com/wpush/v2/gAAAA",
    "https://wns2-par02p.notify.windows.com/w/?token=BQYAAA%3d",
    "https://FCM.googleapis.com:443/x",
  ])("takes %s", (address) => {
    expect(pushEndpoint(address)?.protocol).toBe("https:");
  });

  it.each([
    "http://fcm.googleapis.com/x",
    "https://fcm.googleapis.com:8443/x",
    "https://user@fcm.googleapis.com/x",
    "https://:secret@fcm.googleapis.com/x",
    "https://x.push.apple.com.evil.example/x",
    "https://evilnotify.windows.com/x",
    "https://googleapis.com/x",
    "https://storage.googleapis.com/x",
    "https://fcm.googleapis.com@127.0.0.1/x",
    "https://127.0.0.1/fcm.googleapis.com",
    "https://[::1]/",
    "https://localhost/",
    "https://postgres:5432/",
    "https://evil.example/#fcm.googleapis.com",
    "https://evil.example\\.push.apple.com/",
    "https://fcm.googleapis.com./x",
    "https://fcm.goo\tgleapis.com/x",
    "https://fcm.googleapis.com/é",
    " https://fcm.googleapis.com/x",
    "ftp://fcm.googleapis.com/x",
    "fcm.googleapis.com/x",
    "",
    `https://fcm.googleapis.com/${"x".repeat(2048)}`,
  ])("refuses %j", (address) => {
    expect(pushEndpoint(address)).toBeUndefined();
  });

  it("refuses every other host, whatever surrounds the name", () => {
    fc.assert(
      fc.property(fc.webUrl({ validSchemes: ["https"], withFragments: true, withQueryParameters: true }), (url) => {
        const found = pushEndpoint(url);
        return found === undefined || /(^|\.)(fcm\.googleapis\.com|push\.apple\.com|updates\.push\.services\.mozilla\.com|notify\.windows\.com)$/.test(found.hostname);
      }),
    );
  });
});

describe("whether an install sends notifications", () => {
  it("needs a contact, and can be switched off", () => {
    const origin = "https://erp.example.com";
    expect(pushContact(undefined, undefined, origin)).toBe(origin);
    expect(pushContact("", " mailto:admin@example.com ", origin)).toBe("mailto:admin@example.com");
    expect(pushContact(undefined, "mailto:admin@example.com", undefined)).toBe("mailto:admin@example.com");
    expect(pushContact(undefined, undefined, "http://localhost:4000")).toBeUndefined();
    expect(pushContact(undefined, undefined, undefined)).toBeUndefined();
    expect(pushContact("off", "mailto:admin@example.com", origin)).toBeUndefined();
  });

  it("refuses a setting it cannot read", () => {
    for (const [push, contact] of [["false", ""], ["OFF", ""], ["", "admin@example.com"], ["", "https://example.com"], ["", "mailto:"], ["", "mailto:a@b?cc=c@d"], ["", "mailto:a@b,c@d"]] as const) {
      expect(() => pushContact(push, contact, undefined)).toThrow(PushSettingError);
    }
  });
});
