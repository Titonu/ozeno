// Checks the control register, docs/assurance.md (specs/assurance.spec.md section 3).
// A control may say "met" only if a test carries the invariant that proves it.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const COLUMNS = ["Control", "Rule", "Answers", "Enforced in", "Proven by", "Status", "Owner"];
const STATUSES = new Set(["met", "partly", "gap"]);
const INVARIANT = /\bI-[A-Z]+-\d+\b/g;

/** The invariant ids in the titles of tests. Comments and skipped tests do not count, and a file that skips a whole group proves nothing. */
export function provenInvariants(source) {
  const ids = new Set();
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "");
  if (/^\s*describe\.(?:skip|skipIf|runIf|todo)\b/m.test(code)) return ids;
  for (const [, , title] of code.matchAll(/\b(?<!\.)(?:describe|it|test)\(\s*(["'`])((?:(?!\1).)*)\1/g)) {
    for (const [id] of title.matchAll(INVARIANT)) ids.add(id);
  }
  return ids;
}

/** Problems in the register, as sentences. */
export function registerProblems(register, proven, pathExists) {
  const lines = register.split("\n");
  const header = `| ${COLUMNS.join(" | ")} |`;
  const starts = lines.flatMap((line, index) => (line.trim() === header ? [index] : []));
  if (starts.length !== 1) return [`The register needs exactly one table with the columns ${COLUMNS.join(", ")}. Found ${starts.length}.`];

  const problems = [];
  const seen = new Set();
  let rows = 0;
  let ended = false;
  for (const line of lines.slice(starts[0] + 2)) {
    if (!line.trim().startsWith("|")) {
      ended = true;
      continue;
    }
    if (ended) {
      problems.push(`A table row stands apart from the register, so nothing would check it: ${line.trim().slice(0, 60)}`);
      continue;
    }
    rows++;
    const cells = line.trim().slice(1, -1).split("|").map((cell) => cell.trim());
    const [control, rule, answers, enforced, provenBy, status, owner] = cells;
    if (cells.length !== COLUMNS.length) {
      problems.push(`${control}: ${cells.length} cells, not ${COLUMNS.length}.`);
      continue;
    }
    if (!/^[A-Z]{3}-\d{2}$/.test(control)) problems.push(`"${control}" is not a control id such as TEN-01.`);
    if (seen.has(control)) problems.push(`${control} is listed twice.`);
    seen.add(control);
    if (rule === "" || answers === "") problems.push(`${control} needs a rule and the item it answers.`);
    if (!STATUSES.has(status)) problems.push(`${control} has the status "${status}". Use met, partly or gap.`);

    const ids = provenBy.match(INVARIANT) ?? [];
    if (status === "met" && ids.length === 0) problems.push(`${control} is met but names no invariant.`);
    if (status !== "met" && (owner === "" || owner === "-")) problems.push(`${control} is ${status} and names no owner. Name a slice, or write "not planned".`);
    for (const id of ids) {
      if (!proven.has(id)) problems.push(`${control} names ${id}, which is in the title of no test.`);
    }
    const paths = [...enforced.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
    if (status === "met" && paths.length === 0) problems.push(`${control} is met but names no file that enforces it.`);
    for (const path of paths) {
      if (!pathExists(path)) problems.push(`${control} names a file that does not exist: ${path}`);
    }
  }
  if (rows === 0) problems.push("The register has no rows.");
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" }).split("\n");
  const proven = new Set();
  for (const file of files.filter((name) => /\.test\.(ts|tsx|mjs)$/.test(name) && existsSync(join(root, name)))) {
    for (const id of provenInvariants(readFileSync(join(root, file), "utf8"))) proven.add(id);
  }
  const problems = registerProblems(readFileSync(join(root, "docs/assurance.md"), "utf8"), proven, (path) => existsSync(join(root, path)));
  if (problems.length > 0) {
    console.error(`docs/assurance.md: ${problems.length} problem(s)\n\n${problems.join("\n")}`);
    process.exit(1);
  }
  console.log("docs/assurance.md: every met control is proven by a test.");
}
