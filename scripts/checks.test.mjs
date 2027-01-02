// Run: node --test scripts/checks.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { provenInvariants, registerProblems } from "./check-assurance.mjs";
import { EXEMPT, specProblems } from "./check-specs.mjs";
import { auditFindings, blocking, ignoreProblems, imageFindings } from "./check-vulnerabilities.mjs";

const HEAD = "| Control | Rule | Answers | Enforced in | Proven by | Status | Owner |\n|---|---|---|---|---|---|---|\n";
const check = (...rows) => registerProblems(HEAD + rows.join("\n"), new Set(["I-AAA-01"]), (path) => path === "real.ts");

test("I-ASR-01: a met control needs an invariant that is in the title of a test", () => {
  assert.deepEqual(check("| TEN-01 | r | V1 | `real.ts` | I-AAA-01 | met | - |"), []);
  assert.match(check("| TEN-01 | r | V1 | `real.ts` | - | met | - |").join(), /names no invariant/);
  assert.match(check("| TEN-01 | r | V1 | `real.ts` | I-AAA-01, I-AAA-02 | met | - |").join(), /I-AAA-02, which is in the title of no test/);
  assert.match(check("| TEN-01 | r | V1 | `gone.ts` | I-AAA-01 | met | - |").join(), /does not exist/);
  assert.match(check("| TEN-01 | r | V1 | code | I-AAA-01 | met | - |").join(), /names no file/);
});

test("I-ASR-01: a gap needs an owner, and a broken register never passes", () => {
  assert.deepEqual(check("| TEN-01 | r | V1 | - | - | gap | not planned |"), []);
  assert.match(check("| TEN-01 | r | V1 | - | - | gap | - |").join(), /names no owner/);
  assert.match(check("| TEN-01 | r | V1 | - | - | done | x |").join(), /Use met, partly or gap/);
  assert.match(check("| TEN-01 | r | V1 | - | - | gap |").join(), /6 cells/);
  assert.match(check("| TEN-01 | r | V1 | - | - | gap | x |", "| TEN-01 | r | V1 | - | - | gap | x |").join(), /listed twice/);
  assert.match(check().join(), /no rows/);
  assert.match(check("| TEN-01 | r | V1 | - | - | gap | x |", "", "| TEN-02 | r | V1 | - | - | met | - |").join(), /stands apart/);
  assert.match(registerProblems("no table", new Set(), () => true).join(), /exactly one table/);
});

test("only the title of a test that runs proves an invariant", () => {
  const source = [
    "/** I-AAA-01 */",
    "// it('I-AAA-02')",
    'describe("I-AAA-03 and I-AAA-04: a company\'s books", () => {',
    'it.skip("I-AAA-05", run)',
    "const id = 'I-AAA-07';",
  ].join("\n");
  assert.deepEqual([...provenInvariants(source)], ["I-AAA-03", "I-AAA-04"]);
  assert.deepEqual([...provenInvariants('run(); // it("I-AAA-01", run)')], []);
  assert.deepEqual([...provenInvariants('describe.skip("off", () => {\n  it("I-AAA-01", run);\n});')], []);
});

test("I-ASR-01: a spec outside the fixed list needs threats and controls", () => {
  const problems = (text, name = "new.spec.md") => specProblems(new Map([[name, text]]));
  assert.match(problems("# New\n\n## 1. Problem\nx\n").join(), /has no section/);
  assert.match(problems("# New\n\nThreats and controls\n").join(), /has no section/);
  assert.match(problems("# New\n\n```\n## Threats and controls\nx\n```\n").join(), /has no section/);
  assert.match(problems("# New\n\n## 3. Threats and controls\n\n## 4. Next\nx\n").join(), /empty/);
  assert.deepEqual(problems("# New\n\n## 3. Threats and controls\n\n- One.\n\n## 4. Next\n"), []);
  assert.deepEqual(problems("# New\n\n## Threats and controls\nOne.\n"), []);
  assert.deepEqual(problems("# Old\n", "identity.spec.md"), []);
  assert.equal(EXEMPT.has("phone.spec.md") || EXEMPT.has("demo-site.spec.md"), false);
});

const advisory = { github_advisory_id: "GHSA-aaaa", cves: ["CVE-2026-1"], severity: "high", module_name: "m", vulnerable_versions: "<2", patched_versions: ">=2" };
const audit = (...advisories) => auditFindings({ advisories: Object.fromEntries(advisories.map((a, i) => [i, a])), metadata: { vulnerabilities: {} } });
const ignore = { id: "CVE-2026-1", reason: "The function is never called.", until: "2027-01-31" };

test("a high finding with a fix blocks; a lower one, one without a fix and an ignored one do not", () => {
  assert.equal(blocking(audit(advisory), []).length, 1);
  assert.equal(blocking(audit({ ...advisory, severity: "critical" }), []).length, 1);
  assert.equal(blocking(audit({ ...advisory, severity: "moderate" }), []).length, 0);
  assert.equal(blocking(audit({ ...advisory, patched_versions: "<0.0.0" }), []).length, 0);
  assert.equal(blocking(audit(advisory), [ignore]).length, 0);
  assert.equal(blocking(audit(advisory), [{ ...ignore, id: "GHSA-aaaa" }]).length, 0);
});

test("the image scan follows the same rule and must have read the whole image", () => {
  const found = { VulnerabilityID: "CVE-2026-1", Severity: "HIGH", PkgName: "tar", InstalledVersion: "1", FixedVersion: "2" };
  const report = { Results: [{ Class: "os-pkgs", Target: "alpine" }, { Class: "lang-pkgs", Target: "Node.js", Vulnerabilities: [found] }] };
  assert.equal(blocking(imageFindings(report), []).length, 1);
  assert.equal(blocking(imageFindings(report), [ignore]).length, 0);
  assert.throws(() => imageFindings({ Results: [report.Results[0]] }), /lang-pkgs/);
  assert.throws(() => imageFindings({}), /os-pkgs/);
});

test("an audit the registry refused is not a clean audit", () => {
  assert.throws(() => auditFindings({ error: { code: "ERR_PNPM_AUDIT_BAD_RESPONSE" } }), /not a finished audit/);
  assert.throws(() => auditFindings({}), /not a finished audit/);
});

test("an ignore entry needs a reason and a date that has not passed", () => {
  const on = (entry, today = "2027-01-31") => ignoreProblems([entry], today).length;
  assert.equal(on(ignore), 0);
  assert.equal(on(ignore, "2027-02-01"), 1);
  assert.equal(on({ ...ignore, until: undefined }), 1);
  assert.equal(on({ ...ignore, until: "2027-02-31" }), 1);
  assert.equal(on({ ...ignore, reason: "" }), 1);
  assert.equal(on({ ...ignore, id: "tar" }), 1);
  assert.equal(ignoreProblems({}, "2027-01-31").length, 1);
});

test("the Compose file gives the public address no default, so the server can warn that nobody set it", () => {
  const compose = readFileSync(new URL("../docker-compose.yml", import.meta.url), "utf8");
  for (const name of ["OZENO_PUBLIC_ORIGIN", "OZENO_ALLOWED_HOSTS"]) {
    assert.match(compose, new RegExp(`^ +${name}: \\$\\{${name}:-\\}$`, "m"));
  }
});
