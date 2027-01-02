// Every spec has a section "Threats and controls" (specs/assurance.spec.md section 4).
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The specs that existed when the assurance spec was frozen. Never add to this list. */
export const EXEMPT = new Set([
  "accounting-settlements.spec.md",
  "accounting.spec.md",
  "assurance.spec.md",
  "bank-reconciliation.spec.md",
  "crm.spec.md",
  "demo-company.spec.md",
  "foundation.spec.md",
  "hardening.spec.md",
  "identity.spec.md",
  "inventory-slice2.spec.md",
  "inventory.spec.md",
  "invoice-discount.spec.md",
  "kernel.spec.md",
  "mcp-server.spec.md",
  "multi-currency-fx.spec.md",
  "page-loading.spec.md",
  "persistence.spec.md",
  "proposals.spec.md",
  "pulse-slice2.spec.md",
  "pulse.spec.md",
  "purchase.spec.md",
  "record-page.spec.md",
  "reorder-rules.spec.md",
  "self-hosting-guide.spec.md",
  "server.spec.md",
  "setup.spec.md",
  "void-date.spec.md",
  "web.spec.md",
  "zenui-v2-1.spec.md",
  "zenui-v2.spec.md",
]);

/** Problems in the specs, as sentences. `specs` maps a file name to its text. */
export function specProblems(specs) {
  const problems = [];
  for (const [name, text] of specs) {
    if (EXEMPT.has(name)) continue;
    const prose = text.replace(/^```[\s\S]*?^```/gm, "");
    const section = /^## (?:\d+\. )?Threats and controls[ \t]*\n([\s\S]*?)(?=^## |$(?![\s\S]))/m.exec(prose);
    if (section === null) problems.push(`specs/${name} has no section "Threats and controls".`);
    else if (section[1].trim() === "") problems.push(`specs/${name} has an empty section "Threats and controls".`);
  }
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const folder = join(dirname(fileURLToPath(import.meta.url)), "../specs");
  const specs = new Map(
    readdirSync(folder).filter((name) => name.endsWith(".md")).map((name) => [name, readFileSync(join(folder, name), "utf8")]),
  );
  const problems = specProblems(specs);
  if (problems.length > 0) {
    console.error(`${problems.join("\n")}\n\nSay what the slice adds that can be abused, by whom, the rows of docs/assurance.md it changes, what it logs, and what personal data it stores.`);
    process.exit(1);
  }
  console.log("Every spec since the assurance slice has its threats and controls.");
}
