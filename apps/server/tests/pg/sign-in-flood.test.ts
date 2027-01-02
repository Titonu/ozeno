import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestDatabase, disposeTestDatabase, type TestDatabase } from "@ozeno/kernel/db/testing";

/** A file of its own, because the tables must never have had statistics (specs/assurance.spec.md §7). */

let test: TestDatabase;

beforeAll(async () => {
  test = await createTestDatabase();
  for (const table of ["refusal_counts", "login_addresses", "login_failures"]) {
    await test.owner.query(`ALTER TABLE ozeno_auth.${table} SET (autovacuum_enabled = false)`);
  }
}, 180_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 180_000);

it("I-ASR-09: a flood on a new database does not slow down with every stored row", async () => {
  // About a second. It took a minute while the clean-up searched again for every stored row.
  const begun = performance.now();
  await test.app.query(
    `SELECT set_config('app.caller_address', '198.0.' || (n / 250) || '.' || (n % 250), false), ozeno_auth.count_refused_token(),
            ozeno_auth.login('flood' || n || '@x.test', $1, $2, true) FROM generate_series(1, 600) n`,
    [randomBytes(32), randomBytes(32)],
  );
  expect(performance.now() - begun).toBeLessThan(15_000);
  expect((await test.owner.query("SELECT count(*)::int AS n FROM ozeno_auth.login_addresses")).rows).toEqual([{ n: 600 }]);
}, 120_000);
