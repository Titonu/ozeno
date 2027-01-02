import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * DEMO-01 (specs/demo-company.spec.md §10): the demo is built from registered actions and reads only.
 * A file in `src/demo/` that imports a module command, a table or SQL fails here.
 */

const DEMO_DIR = join(import.meta.dirname, "../src/demo");
const FILES = readdirSync(DEMO_DIR).filter((name) => name.endsWith(".ts"));

/** What the kernel's database entry offers that is neither a table nor a module command. */
const KERNEL_DB_VALUES = new Set(["assertPermitted", "authorizedRead", "ROLE_PERMISSIONS", "runCommand", "withCompanyTransaction"]);
/** Modules a demo file may take only these names from. The purchasing limits are an action with a route of its own. */
const NAMED_ONLY: Readonly<Record<string, ReadonlySet<string>>> = {
  "@ozeno/kernel/db": KERNEL_DB_VALUES,
  "../commands.js": new Set(["savePurchasingSettings"]),
  // The third exception of section 3: the agent is created the way the Agents screen creates one, by the owner signed in.
  "../agents.js": new Set(["AGENT_PERMISSIONS", "createAgent", "listAgents", "revokeAgent"]),
  "../auth.js": new Set(["loginUser", "logoutSession"]),
};
const ALLOWED_MODULES = [/^node:crypto$/, /^zod$/, /^\.\/[a-z]+\.js$/, /^\.\.\/actions\.js$/, /^\.\.\/commands\.js$/, /^\.\.\/agents\.js$/, /^\.\.\/auth\.js$/, /^\.\.\/reads\.js$/, /^@ozeno\/kernel$/, /^@ozeno\/kernel\/db$/];
const IMPORT = /import\s+(type\s+)?(?:\{([^}]*)\}|[\w*\s,]+)\s+from\s+"([^"]+)"/g;

describe("DEMO-01: the demo only uses actions and reads", () => {
  it("has chapter files to check", () => {
    expect(FILES).toEqual(expect.arrayContaining(["base.ts", "build.ts", "runner.ts"]));
  });

  it.each(FILES)("%s imports nothing that writes by itself", (file) => {
    const source = readFileSync(join(DEMO_DIR, file), "utf8");
    const problems: string[] = [];
    for (const [, typeOnly, names, from] of source.matchAll(IMPORT)) {
      if (typeOnly !== undefined) {
        continue;
      }
      if (!ALLOWED_MODULES.some((pattern) => pattern.test(from!))) {
        problems.push(`imports ${from}`);
      }
      const allowedNames = NAMED_ONLY[from!];
      if (allowedNames !== undefined) {
        const values = (names ?? "").split(",").map((name) => name.trim()).filter((name) => name.length > 0 && !name.startsWith("type "));
        problems.push(...values.filter((name) => !allowedNames.has(name)).map((name) => `uses ${name} from ${from}`));
      }
    }
    if (/\bimport\s*\*|\bimport\s*\(|\bexport\s+[*{][^;]*\bfrom\b|\brequire\s*\(/.test(source)) {
      problems.push("imports in a way this check cannot read");
    }
    if (/\bsql`|\.execute\(|\.query\(|\bdb\s*\.\s*(?:insert|update|delete|select)\(/.test(source)) {
      problems.push("writes SQL");
    }
    expect(problems).toEqual([]);
  });

  it("counts every import statement", () => {
    for (const file of FILES) {
      const source = readFileSync(join(DEMO_DIR, file), "utf8");
      expect([file, [...source.matchAll(IMPORT)].length]).toEqual([file, (source.match(/^import\s/gm) ?? []).length]);
    }
  });
});
