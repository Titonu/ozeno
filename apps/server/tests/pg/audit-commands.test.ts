import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appendAuditEvent, type AuditEvent } from "@ozeno/kernel";
import { appendAuditRow, auditHead, companiesToAudit, loadAuditChain, verifyAudit } from "@ozeno/kernel/db";
import { createTestDatabase, disposeTestDatabase, tx, type TestDatabase } from "@ozeno/kernel/db/testing";
import { AuditFileError, auditLine, readAuditFile } from "../../src/audit-file.js";
import { provisionCompany } from "./fixtures.js";

/** `admin audit-head` and `admin verify-audit` (specs/assurance.spec.md §8). */

const TSX = fileURLToPath(new URL("../../node_modules/.bin/tsx", import.meta.url));
const ADMIN = fileURLToPath(new URL("../../src/admin.ts", import.meta.url));
/** One from creating the company, and the notes. */
const EVENTS = 8;
type Statement = readonly [sql: string, values?: readonly unknown[]];
const scopeOf = (tenantId: string, companyId: string) => ({ tenantId, companyId, actorType: "human" as const, actorId: "tester", permissions: [] });
const A = scopeOf("t", "a");
const B = scopeOf("t", "b");
const EMPTY = scopeOf("t", "none");
/** The same company id in another tenant. */
const OTHER = scopeOf("u", "a");

let test: TestDatabase;
let folder: string;

beforeAll(async () => {
  test = await createTestDatabase();
  folder = mkdtempSync(path.join(os.tmpdir(), "ozeno-audit-"));
  for (const scope of [A, B, EMPTY, OTHER]) {
    await provisionCompany(test, scope.tenantId, scope.companyId, "Co");
  }
  for (const scope of [A, B, OTHER]) {
    for (let n = 2; n <= EVENTS; n++) {
      await tx(test, scope, (db) => appendAuditRow(db, scope, { entity: "note", recordId: `r${n}`, action: "add", payload: { n } }));
    }
  }
}, 180_000);

afterAll(async () => {
  rmSync(folder, { recursive: true, force: true });
  await disposeTestDatabase(test);
}, 180_000);

function admin(args: readonly string[], input = "") {
  const url = new URL(env["DATABASE_URL"]!);
  url.pathname = `/${test.dbName}`;
  const { status, stdout, stderr } = spawnSync(TSX, [ADMIN, ...args], { input, encoding: "utf8", env: { ...env, DATABASE_OWNER_URL: url.toString() } });
  return { status, stdout, stderr };
}

/** Changes the stored log as an operator with the owner login could, looks, and puts it back. */
async function tampered(statements: readonly Statement[], look: () => Promise<void> | void): Promise<void> {
  const client = await test.owner.connect();
  const change = async (run: () => Promise<void>) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await run();
    await client.query("COMMIT");
  };
  try {
    await client.query("CREATE TEMP TABLE kept AS SELECT * FROM ozeno.audit_events");
    await change(async () => {
      for (const [sql, values] of statements) {
        await client.query(sql, [...(values ?? [])]);
      }
    });
    await look();
  } finally {
    await client.query("ROLLBACK");
    await change(async () => {
      await client.query("DELETE FROM ozeno.audit_events");
      await client.query("INSERT INTO ozeno.audit_events SELECT * FROM kept");
    });
    await client.query("DROP TABLE kept");
    client.release();
  }
}
const WHERE_B = "WHERE tenant_id = 't' AND company_id = 'b'";

/** Company b's log as somebody who knows the rule would write it again, with another event at `seq`. */
async function forged(seq: number): Promise<readonly Statement[]> {
  const chain = await tx(test, B, (db) => loadAuditChain(db, B));
  let made: readonly AuditEvent[] = [];
  for (const event of chain) {
    made = appendAuditEvent(made, {
      tenantId: B.tenantId,
      companyId: B.companyId,
      entity: event.entity,
      recordId: event.recordId,
      actorType: event.actorType!,
      actorId: event.actorId,
      action: event.action,
      payload: event.seq === seq ? { n: "forged" } : (JSON.parse(event.payload!) as unknown),
      createdAt: event.createdAt,
    });
  }
  return made.map((event) => [
    `UPDATE ozeno.audit_events SET payload = $2, payload_hash = $3, prev_hash = $4, hash = $5 ${WHERE_B} AND seq = $1`,
    [event.seq, event.payload, event.payloadHash, event.prevHash, event.hash],
  ]);
}

describe("I-ASR-12: a changed audit log is found and named", () => {
  it("passes an untouched log, at every batch size", async () => {
    expect(await companiesToAudit(test.owner)).toEqual([A, B, EMPTY, OTHER].map(({ tenantId, companyId }) => ({ tenantId, companyId })));
    for (const batch of [1, 3, 1000]) {
      expect(await verifyAudit(test.owner, B, undefined, batch)).toEqual({ holds: true, events: EVENTS });
    }
    expect(await verifyAudit(test.owner, EMPTY)).toEqual({ holds: true, events: 1 });
    // A company whose events are all gone has none that is out of place. Only a kept head shows it.
    await tampered([[`DELETE FROM ozeno.audit_events ${WHERE_B}`]], async () => {
      expect(await auditHead(test.owner, B)).toMatchObject({ seq: 0, at: null });
      expect(await verifyAudit(test.owner, B, { seq: 0, hash: "none" })).toEqual({ holds: true, events: 0 });
    });
  });

  it("names every single event that was changed", async () => {
    for (let n = 1; n <= EVENTS; n++) {
      await tampered([[`UPDATE ozeno.audit_events SET actor_id = 'somebody else' ${WHERE_B} AND seq = $1`, [n]]], async () => {
        expect(await verifyAudit(test.owner, B)).toEqual({ holds: false, event: n, reason: "broken" });
        expect(await verifyAudit(test.owner, A)).toEqual({ holds: true, events: EVENTS });
      });
    }
  }, 60_000);

  it("finds a log that was rewritten whole, or cut short, only against a head kept before", async () => {
    const kept = await auditHead(test.owner, B);
    expect(kept).toMatchObject({ seq: EVENTS, hash: expect.stringMatching(/^sha256:/) as string });
    await tampered(await forged(3), async () => {
      expect(await verifyAudit(test.owner, B)).toEqual({ holds: true, events: EVENTS });
      expect(await verifyAudit(test.owner, B, kept)).toEqual({ holds: false, event: EVENTS, reason: "rewritten" });
    });
    await tampered([[`DELETE FROM ozeno.audit_events ${WHERE_B} AND seq > 5`]], async () => {
      expect(await verifyAudit(test.owner, B)).toEqual({ holds: true, events: 5 });
      expect(await verifyAudit(test.owner, B, kept)).toEqual({ holds: false, event: EVENTS, reason: "rewritten" });
    });
  });

  it("goes on matching a kept head while the log grows", async () => {
    const kept = await auditHead(test.owner, A);
    await tx(test, A, (db) => appendAuditRow(db, A, { entity: "note", recordId: "later", action: "add", payload: null }));
    expect(await verifyAudit(test.owner, A, kept)).toEqual({ holds: true, events: EVENTS + 1 });
  });

  it("needs no login that skips row-level security", async () => {
    const role = `ozeno_audit_${randomBytes(6).toString("hex")}`;
    await test.owner.query(`CREATE ROLE "${role}" NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    await test.owner.query(`GRANT USAGE ON SCHEMA ozeno, ozeno_auth TO "${role}"`);
    await test.owner.query(`GRANT SELECT ON ozeno.audit_events, ozeno.companies, ozeno_auth.company_list TO "${role}"`);
    await test.owner.query(`GRANT EXECUTE ON FUNCTION ozeno_auth.all_companies() TO "${role}"`);
    const url = new URL(env["DATABASE_URL"]!);
    url.pathname = `/${test.dbName}`;
    const plain = new Pool({ connectionString: url.toString(), max: 1, options: `-c role=${role}` });
    try {
      // Bound by the policies: without a scope it sees no event at all.
      expect((await plain.query("SELECT current_user AS who, (SELECT count(*)::int FROM ozeno.audit_events) AS events")).rows).toEqual([{ who: role, events: 0 }]);
      expect(await companiesToAudit(plain)).toHaveLength(4);
      expect(await verifyAudit(plain, B, await auditHead(plain, B))).toEqual({ holds: true, events: EVENTS });
    } finally {
      await plain.end();
      await test.owner.query(`DROP OWNED BY "${role}"`);
      await test.owner.query(`DROP ROLE "${role}"`);
    }
  });

  it("is out of reach of the application login", async () => {
    await expect(test.app.query("SELECT * FROM ozeno_auth.all_companies()")).rejects.toMatchObject({ code: "42501" });
    await expect(test.app.query("SELECT * FROM ozeno_auth.company_list")).rejects.toMatchObject({ code: "42501" });
  });
});

describe("I-ASR-12: the commands", () => {
  it("print the heads, and compare the log with them later", async () => {
    const heads = admin(["audit-head"]);
    expect([heads.status, heads.stderr]).toEqual([0, ""]);
    expect(readAuditFile(heads.stdout)).toEqual(await Promise.all([A, B, EMPTY, OTHER].map((scope) => auditHead(test.owner, scope))));
    const file = path.join(folder, "kept.jsonl");
    writeFileSync(file, heads.stdout);

    const all = admin(["verify-audit"]);
    expect([all.status, all.stderr, all.stdout.trim().split("\n")]).toEqual([0, "", ["t/a: 9 events hold", "t/b: 8 events hold", "t/none: 1 event holds", "u/a: 8 events hold"]]);
    expect(admin(["verify-audit", "--expect", file]).stdout).toContain("t/b: 8 events hold, and event 8 is the one in the kept file");
    expect(admin(["verify-audit", "--expect", "-"], heads.stdout).status).toBe(0);
    expect(admin(["verify-audit", "--company", "a"]).stdout.trim().split("\n")).toHaveLength(2);
    expect(admin(["verify-audit", "--company", "a", "--tenant", "u"]).stdout.trim()).toBe("u/a: 8 events hold");

    await tampered([[`UPDATE ozeno.audit_events SET action = 'other' ${WHERE_B} AND seq = 4`]], () => {
      const broken = admin(["verify-audit"]);
      expect([broken.status, broken.stderr.includes("t/b: the audit log is broken at event 4")]).toEqual([1, true]);
      expect(admin(["verify-audit", "--company", "a"]).status).toBe(0);
    });
    await tampered(await forged(2), () => {
      expect(admin(["verify-audit"]).status).toBe(0);
      const rewritten = admin(["verify-audit", "--expect", file]);
      expect([rewritten.status, rewritten.stderr.includes("t/b: event 8 is not the one in the kept file")]).toEqual([1, true]);
    });
  }, 120_000);

  it("tell two companies apart whose ids read the same when joined", async () => {
    const twins = [scopeOf("x", "y/z"), scopeOf("x/y", "z")];
    await provisionCompany(test, "x", "y/z", "One");
    await provisionCompany(test, "x/y", "z", "Two");
    const heads = await Promise.all(twins.map((scope) => auditHead(test.owner, scope)));
    expect(heads[0]!.hash).not.toBe(heads[1]!.hash);
    const both = admin(["verify-audit", "--expect", "-"], heads.map(auditLine).join("\n"));
    expect([both.status, both.stderr]).toEqual([0, ""]);
    // One of two such companies is gone from the database. The other must not stand in for it.
    await provisionCompany(test, "p", "q/r", "Three");
    const gone = admin(["verify-audit", "--expect", "-"], auditLine({ ...(await auditHead(test.owner, scopeOf("p", "q/r"))), tenantId: "p/q", companyId: "r" }));
    expect([gone.status, gone.stderr.includes("the database does not have it")]).toEqual([1, true]);
  }, 60_000);

  it("never pass a check that compared or read nothing", () => {
    const line = (tenantId: string, companyId: string) => auditLine({ tenantId, companyId, seq: 0, hash: `sha256:${"0".repeat(64)}`, at: null });
    for (const [args, input, words] of [
      [["--company", "nobody"], "", "no such company"],
      [["--expect", "-"], "", "holds no line"],
      [["--expect", "-", "--company", "b"], line("t", "a"), "does not name this company"],
      [["--expect", "-"], line("t", "gone"), "t/gone: the kept file names this company"],
      [["--expect", path.join(folder, "missing")], "", "could not be read"],
    ] as const) {
      const run = admin(["verify-audit", ...args], input);
      expect([run.status, run.stderr.includes(words)], words).toEqual([1, true]);
    }
  }, 60_000);

  it("refuse a kept file that is cut off, changed in form or mixed", () => {
    const good = auditLine({ tenantId: "t", companyId: "a", seq: 3, hash: `sha256:${"a".repeat(64)}`, at: "2027-01-02T00:00:00.000Z" });
    expect(readAuditFile(`${good}\r\n\n`)).toHaveLength(1);
    for (const bad of ["", "\n", good.slice(0, -5), `${good}\nnot json`, `${good}\n${good}`, good.replace('"event":3', '"event":"3"'), good.replace("sha256:", "")]) {
      expect(() => readAuditFile(bad), bad).toThrow(AuditFileError);
    }
  });
});
