// Checks docs/self-hosting.md against specs/self-hosting-guide.spec.md section 8, without starting anything.
// The smoke test (scripts/self-hosting-smoke.sh) proves the commands work; this proves the guide and the
// smoke test are still the same commands, and that the guide keeps its shape.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const docs = join(root, "docs");
const guide = readFileSync(join(docs, "self-hosting.md"), "utf8");
const smoke = readFileSync(join(root, "scripts/self-hosting-smoke.sh"), "utf8");
const problems = [];

const SECTIONS = [
  "Before you start",
  "What you need",
  "Install",
  "Create your company",
  "Sign in and set up",
  "Try it with demo data",
  "Invite people",
  "Put it behind HTTPS",
  "Plain HTTP on your own machine",
  "Notifications",
  "Update",
  "Back up and restore",
  "Reset a password",
  "Stop or remove",
  "When something goes wrong",
];
/** Sections whose every command the smoke test must run, word for word. */
const PROVEN = ["Install", "Create your company", "Try it with demo data", "Notifications", "Back up and restore", "Reset a password"];
/** Commands the smoke test cannot run: it starts inside a checkout, so it never fetches one. */
const NOT_RUN = new Set(["git clone https://github.com/Titonu/ozeno.git", "cd ozeno"]);

// 1. Every section, in order.
const headings = [...guide.matchAll(/^## (.+)$/gm)].map((match) => match[1].trim());
if (JSON.stringify(headings) !== JSON.stringify(SECTIONS)) {
  problems.push(`The sections are not the ones the spec lists, in its order.\n  found: ${headings.join(" | ")}`);
}

// 5. One top heading, then one plain paragraph of 50 to 160 characters.
const opening = /^# [^\n]+\n\n([^\n]+)\n\n/.exec(guide);
if (!opening) {
  problems.push("The file must start with one # heading followed by one paragraph.");
} else if (opening[1].length < 50 || opening[1].length > 160 || /[*_`[\]<>#|]/.test(opening[1])) {
  problems.push(`The first paragraph must be 50 to 160 characters of plain text. It is ${opening[1].length} long.`);
}

// 3. The guide's commands are the smoke test's commands.
const oneLine = (text) => text.replace(/\\\n/g, " ").replace(/[ \t]+/g, " ").trim();
const smokeText = oneLine(smoke);
function sectionBody(name) {
  const start = guide.indexOf(`\n## ${name}\n`);
  const next = guide.indexOf("\n## ", start + 1);
  return guide.slice(start, next === -1 ? undefined : next);
}
const commandsOf = (text) =>
  [...text.matchAll(/```sh\n([\s\S]*?)```/g)].flatMap((block) => oneLine(block[1]).split("\n").map((line) => line.trim()).filter(Boolean));
for (const name of PROVEN) {
  const commands = commandsOf(sectionBody(name));
  if (commands.length === 0) problems.push(`"${name}" has no command.`);
  for (const command of commands) {
    if (!NOT_RUN.has(command) && !smokeText.includes(command)) {
      problems.push(`"${name}" has a command the smoke test does not run:\n  ${command}`);
    }
  }
}

// 6. No password in a command, and none of the words that promise more than a guide can.
for (const command of commandsOf(guide)) {
  if (/--password|PASSWORD=\S|PGPASSWORD|:\/\/[^\s/]+:[^\s@]+@/i.test(command)) problems.push(`A command carries a password:\n  ${command}`);
}
const prose = guide.replace(/```[\s\S]*?```/g, "");
for (const word of ["simply", "just", "easy", "easily"]) {
  if (new RegExp(`\\b${word}\\b`, "i").test(prose)) problems.push(`The guide uses the word "${word}".`);
}

// 4. Relative links in docs/ lead to files in docs/, and anchors to headings that exist.
const anchorOf = (heading) =>
  heading.trim().toLowerCase().replace(/`/g, "").replace(/[^\p{L}\p{N} _-]/gu, "").replace(/ /g, "-");
const anchorsIn = (text) => new Set([...text.matchAll(/^#{1,6} (.+)$/gm)].map((match) => anchorOf(match[1])));
for (const name of readdirSync(docs).filter((file) => file.endsWith(".md"))) {
  const text = readFileSync(join(docs, name), "utf8");
  for (const [, target] of text.replace(/```[\s\S]*?```/g, "").matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
    const [path, anchor] = target.split("#");
    if (path.startsWith("/") || path.split("/").includes("..")) {
      problems.push(`docs/${name} links outside docs/: ${target}. Use a full GitHub address for files elsewhere in the repository.`);
      continue;
    }
    const file = path === "" ? join(docs, name) : join(docs, path);
    if (!existsSync(file)) {
      problems.push(`docs/${name} links to a file that does not exist: ${target}`);
    } else if (anchor && file.endsWith(".md") && !anchorsIn(readFileSync(file, "utf8")).has(anchor)) {
      problems.push(`docs/${name} links to a heading that does not exist: ${target}`);
    }
  }
}

if (problems.length > 0) {
  console.error(`docs/self-hosting.md: ${problems.length} problem(s)\n\n${problems.join("\n\n")}`);
  process.exit(1);
}
console.log("docs/self-hosting.md matches its spec and its smoke test.");
