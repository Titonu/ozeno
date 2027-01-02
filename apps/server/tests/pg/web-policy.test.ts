import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROLE_PERMISSIONS } from "@ozeno/kernel/db";
import { createTestDatabase, disposeTestDatabase, type TestDatabase } from "@ozeno/kernel/db/testing";
import { createOzenoApp } from "../../src/app.js";
import { httpServer } from "../../src/listen.js";
import { findChrome, openChrome, type Page } from "./chrome.js";
import { createUser, grant, provisionCompany } from "./fixtures.js";
import { DEMO_COMPANY_ID, DEMO_TENANT_ID, seedDemoWorkspace } from "./seed-fixture.js";

/** The web app as it is built, in a real browser, from a server that answers over HTTP (specs/assurance.spec.md §5). */

const WEB = fileURLToPath(new URL("../../../web", import.meta.url));
const PASSWORD = "correct horse battery";
const PUBLIC = "https://erp.example.test";
/** Functions that run in the page. */
const OPEN_PAGE = `(name) => [...document.querySelectorAll("button")].find((one) => one.textContent.trim() === name).click()`;
const IN_MENU = `(name) => [...document.querySelectorAll("button")].some((one) => one.textContent.trim() === name)`;
const IS_OPEN = `(name) =>
  [...document.querySelectorAll("button")].find((one) => one.textContent.trim() === name)?.getAttribute("aria-current") === "page" &&
  document.querySelector("h1") !== null && !document.body.innerText.includes("Loading…")`;
const SIGN_IN = `(email, password) => {
  const fill = (type, text) => {
    const field = document.querySelector('input[type="' + type + '"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  };
  fill("email", email);
  fill("password", password);
}`;
/** Every page of the menu. An owner sees them all. */
const PAGES = ["Approvals", "Accounting", "Sales", "Inventory", "Purchasing", "Contacts", "Reports", "Settings", "Agents", "Members", "Today"];

const chrome = findChrome();
let test: TestDatabase;
let server: Server;
let base: string;
let staticDir: string;

beforeAll(async () => {
  staticDir = await mkdtemp(path.join(os.tmpdir(), "ozeno-web-"));
  const [database] = await Promise.all([
    createTestDatabase(),
    promisify(execFile)(path.join(WEB, "node_modules/.bin/vite"), ["build", "--outDir", staticDir, "--emptyOutDir", "--logLevel", "error"], { cwd: WEB }),
  ]);
  test = database;
  const ctx = { tenantId: DEMO_TENANT_ID, companyId: DEMO_COMPANY_ID, actorType: "human" as const, actorId: "tester", permissions: ROLE_PERMISSIONS.owner };
  await provisionCompany(test, DEMO_TENANT_ID, DEMO_COMPANY_ID, "Ozeno HQ");
  await seedDemoWorkspace(test.app, ctx);
  await grant(test, await createUser(test, "owner@hq.test", PASSWORD), DEMO_TENANT_ID, DEMO_COMPANY_ID, "owner");
  const { app } = createOzenoApp({ pool: test.app, staticDir, secureCookies: false, publicOrigin: PUBLIC, log: () => undefined });
  await new Promise<void>((resolve) => {
    server = httpServer(app.fetch, PUBLIC).listen(0, "127.0.0.1", () => resolve());
  });
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
}, 180_000);

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await disposeTestDatabase(test);
  await rm(staticDir, { recursive: true, force: true });
}, 180_000);

const signInTo = (host: string, origin: string) =>
  createOzenoApp({ pool: test.app, publicOrigin: PUBLIC, log: () => undefined }).app.request(`${host}/api/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ email: "owner@hq.test", password: PASSWORD }),
  });

describe("I-ASR-04: a request for another host changes nothing", () => {
  const sessions = async () => (await test.owner.query<{ n: number }>("SELECT count(*)::int AS n FROM ozeno_auth.sessions")).rows[0]?.n;
  const events = async () => (await test.owner.query<{ n: number }>("SELECT count(*)::int AS n FROM ozeno_auth.auth_events")).rows[0]?.n;

  it("refuses a correct password there, while a loopback host on another port signs in", async () => {
    const before = [await sessions(), await events()];
    const refused = await signInTo("http://evil.example", "http://evil.example");
    expect([refused.status, refused.headers.get("set-cookie")]).toEqual([421, null]);
    expect([await sessions(), await events()]).toEqual(before);

    const own = await signInTo("http://localhost:4199", "http://localhost:4199");
    expect([own.status, own.headers.get("set-cookie") === null]).toEqual([200, false]);
    expect((await signInTo("http://erp.example.test", PUBLIC)).status).toBe(200);
  });
});

describe("I-ASR-03: the built web app under the content policy", () => {
  it("signs in and opens every page with nothing refused by the browser", async (context) => {
    if (chrome === undefined) {
      return context.skip("No Chrome on this machine. CI has one");
    }
    const page: Page = await openChrome(chrome);
    const violations = () => page.run<string[]>("window.refusedByPolicy");
    const until = (look: () => Promise<boolean>, what: string) => expect.poll(look, { timeout: 15_000, interval: 50, message: what }).toBe(true);
    try {
      await page.before(`
        window.refusedByPolicy = [];
        document.addEventListener("securitypolicyviolation", (event) => window.refusedByPolicy.push(event.effectiveDirective + " " + event.blockedURI));
      `);
      await page.open(base);
      await until(() => page.run(`document.querySelector('input[type="email"]') !== null`), "the sign-in page");
      // Through the real form, so that the browser adds the Origin itself under "no-referrer".
      await page.call(SIGN_IN, "owner@hq.test", PASSWORD);
      await page.run(`document.querySelector('form button[type="submit"]').click()`);
      for (const name of PAGES) {
        await until(() => page.call(IN_MENU, name), `${name} in the menu`);
        await page.call(OPEN_PAGE, name);
        await until(() => page.call(IS_OPEN, name), `the page ${name} with its data`);
      }
      // Every font is a file of our own, and each one loads.
      const fonts = await page.run<string[]>(`Promise.all([...document.fonts].map((font) => font.load().then(() => "loaded", () => font.family + " refused")))`);
      expect(fonts.length).toBeGreaterThan(2);
      expect(new Set(fonts)).toEqual(new Set(["loaded"]));
      expect(await violations()).toEqual([]);
      // Before sign-in the app asks who is signed in and is told 401, which Chrome reports as an error.
      expect(page.errors.filter((error) => !/status of 401/.test(error))).toEqual([]);

      // The same browser does refuse what the policy forbids, so the empty list above means something.
      await page.run(`{
        const script = document.createElement("script");
        script.textContent = "window.ranInline = true";
        document.body.append(script);
        const style = document.createElement("style");
        style.textContent = "body { color: red }";
        document.body.append(style);
        const image = new Image();
        image.src = "http://127.0.0.1:1/x.png";
        document.body.append(image);
      }`);
      await expect.poll(async () => (await violations()).map((one) => one.split(" ")[0]).sort(), { timeout: 5_000 }).toEqual(["img-src", "script-src-elem", "style-src-elem"]);
      expect(await page.run<boolean>("window.ranInline === undefined")).toBe(true);
    } finally {
      await page.close();
    }
  }, 120_000);
});
