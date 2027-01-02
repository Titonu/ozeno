// Judges the dependency audit and the image scan by one rule (specs/assurance.spec.md section 4): a vulnerability of
// high severity or above that has a fixed version fails the build, unless .github/vulnerability-ignores.json lists it
// with a reason and a date that has not passed.
//
//   pnpm audit --prod --json > audit.json; node scripts/check-vulnerabilities.mjs audit audit.json
//   trivy image --format json ... > image.json; node scripts/check-vulnerabilities.mjs image image.json
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SERIOUS = new Set(["high", "critical"]);

/** Findings of `pnpm audit --json`. Throws when the answer is not a finished audit, such as a registry error. */
export function auditFindings(report) {
  if (report?.advisories === undefined || report.metadata?.vulnerabilities === undefined) {
    throw new Error("This is not a finished audit. The registry may have refused it.");
  }
  return Object.values(report.advisories).map((advisory) => ({
    ids: [advisory.github_advisory_id, ...(advisory.cves ?? [])].filter(Boolean),
    severity: String(advisory.severity).toLowerCase(),
    name: `${advisory.module_name} ${advisory.vulnerable_versions}`,
    // The registry writes "<0.0.0" when no version fixes it.
    fixedIn: advisory.patched_versions === "<0.0.0" ? "" : (advisory.patched_versions ?? ""),
  }));
}

/** Findings of `trivy image --format json`. Throws unless both the system packages and the Node packages were read. */
export function imageFindings(report) {
  const results = report?.Results ?? [];
  for (const kind of ["os-pkgs", "lang-pkgs"]) {
    if (!results.some((result) => result.Class === kind)) throw new Error(`The scan read no ${kind}. It did not see the whole image.`);
  }
  return results.flatMap((result) =>
    (result.Vulnerabilities ?? []).map((found) => ({
      ids: [found.VulnerabilityID, ...(found.VendorIDs ?? [])],
      severity: String(found.Severity).toLowerCase(),
      name: `${found.PkgName} ${found.InstalledVersion} (${result.Target})`,
      fixedIn: found.FixedVersion ?? "",
    })),
  );
}

/** Problems in the ignore list itself. `today` is YYYY-MM-DD. An entry holds through its date. */
export function ignoreProblems(ignores, today) {
  if (!Array.isArray(ignores)) return ["The ignore list must be a JSON array."];
  return ignores.flatMap((entry) => {
    const name = entry?.id ?? JSON.stringify(entry);
    const problems = [];
    if (!/^(CVE|GHSA)-[\w-]+$/.test(entry?.id ?? "")) problems.push(`${name}: "id" must be a CVE or GHSA number.`);
    if (typeof entry?.reason !== "string" || entry.reason.trim().length < 10) problems.push(`${name}: say why it can be ignored.`);
    const until = entry?.until ?? "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(until) || Number.isNaN(Date.parse(until)) || new Date(until).toISOString().slice(0, 10) !== until) {
      problems.push(`${name}: "until" must be a date such as 2027-03-31.`);
    } else if (until < today) problems.push(`${name}: its date, ${until}, has passed. Fix it, or decide again.`);
    return problems;
  });
}

/** The findings that fail the build, as sentences. */
export function blocking(findings, ignores) {
  const ignored = new Set(ignores.map((entry) => entry.id));
  return findings
    .filter((found) => SERIOUS.has(found.severity) && found.fixedIn !== "" && !found.ids.some((id) => ignored.has(id)))
    .map((found) => `${found.ids[0]} ${found.severity}: ${found.name}, fixed in ${found.fixedIn}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [kind, file] = process.argv.slice(2);
  const read = { audit: auditFindings, image: imageFindings }[kind];
  if (read === undefined || file === undefined) {
    console.error("Usage: node scripts/check-vulnerabilities.mjs audit|image <report.json>");
    process.exit(2);
  }
  const list = join(dirname(fileURLToPath(import.meta.url)), "../.github/vulnerability-ignores.json");
  const ignores = JSON.parse(readFileSync(list, "utf8"));
  const findings = read(JSON.parse(readFileSync(file, "utf8")));
  const listProblems = ignoreProblems(ignores, new Date().toISOString().slice(0, 10));
  const problems = listProblems.length > 0 ? listProblems : [...new Set(blocking(findings, ignores))];
  if (problems.length > 0) {
    console.error(`${problems.length} problem(s) in the ${kind} report\n\n${problems.join("\n")}`);
    process.exit(1);
  }
  console.log(`${kind}: ${findings.length} finding(s), none of them high or above with a fix.`);
}
