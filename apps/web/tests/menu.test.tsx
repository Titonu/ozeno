import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { GROUPS, Menu, WORKSPACES } from "../src/Menu";
import { Agents, NewAgent } from "../src/screens/Agents";

/** The fixed roles, as `packages/kernel/src/db/permissions.ts` lists them. */
const ROLES: Readonly<Record<string, readonly string[]>> = {
  owner: ["crm:read", "crm:write", "crm:invoice", "accounting:read", "accounting:write", "accounting:close_period", "purchase:read", "purchase:write", "purchase:receive", "inventory:read", "inventory:write", "members:manage", "company:configure"],
  accountant: ["accounting:read", "accounting:write", "accounting:close_period", "purchase:read", "purchase:write", "purchase:receive", "crm:read", "crm:invoice", "inventory:read"],
  sales: ["crm:read", "crm:write", "crm:invoice", "inventory:read"],
  warehouse: ["inventory:read", "inventory:write", "purchase:read", "purchase:receive"],
  viewer: ["crm:read", "accounting:read", "purchase:read", "inventory:read"],
  "someone without a role": [],
};
const menu = (permissions: readonly string[], waiting = "") => renderToStaticMarkup(<Menu can={(permission) => permissions.includes(permission)} active="today" waiting={waiting} onOpen={() => undefined} />);
const labels = (shown: string) => [...shown.matchAll(/<button[^>]*class="oz-nav"[^>]*>([^<]+)/g)].map((match) => match[1]!);
const none = () => undefined;

describe("I-UI-13: the menu", () => {
  it("has the three groups in order, each page in one of them", () => {
    expect(GROUPS.map((group) => group.id)).toEqual(["work", "setup", "people"]);
    expect(labels(menu(ROLES.owner!))).toEqual(["Today", "Approvals", "Accounting", "Sales", "Inventory", "Purchasing", "Contacts", "Reports", "Settings", "Agents", "Members"]);
    expect(WORKSPACES.filter((page) => page.group === "setup").map((page) => page.label)).toEqual(["Settings"]);
    expect(WORKSPACES.filter((page) => page.group === "people").map((page) => page.label)).toEqual(["Agents", "Members"]);
  });

  it.each(Object.entries(ROLES))("shows the %s each page they may open once, with one divider fewer than groups", (_role, permissions) => {
    const shown = menu(permissions);
    const open = WORKSPACES.filter((page) => page.permissions === null || page.permissions.some((permission) => permissions.includes(permission)));
    expect(labels(shown)).toEqual(open.map((page) => page.label));
    const groups = new Set(open.map((page) => page.group)).size;
    expect(shown.match(/role="group"/g)?.length).toBe(groups);
    expect(shown.match(/class="oz-menu-line"/g)?.length ?? 0).toBe(groups - 1);
  });

  it("names each group for screen readers only", () => {
    const shown = menu(ROLES.owner!);
    expect(shown.match(/role="group" aria-label="(Work|Setup|People)"/g)).toHaveLength(3);
    expect(shown.replace(/aria-label="[^"]*"/g, "")).not.toMatch(/Work|Setup|People/);
  });

  it("says how many proposals wait", () => {
    expect(menu(ROLES.owner!, "2")).toMatch(/Approvals<span class="tabular-nums">2<span class="oz-sr"> waiting<\/span>/);
    expect(menu(ROLES.owner!)).not.toContain("waiting");
  });
});

describe("I-UI-14: agent tools", () => {
  it("is no page of its own", () => {
    expect(WORKSPACES.map((page) => page.label)).not.toContain("Agent tools");
    expect(WORKSPACES.map((page) => page.id as string)).not.toContain("agent-tools");
  });

  it("are no list on Agents, which only a role that manages members can open", () => {
    const shown = renderToStaticMarkup(<Agents onError={none} onDone={none} />);
    expect(shown).not.toContain("What agents can do");
    expect(shown).toContain("What an agent reads goes to the AI service it runs on.");
    for (const [role, permissions] of Object.entries(ROLES)) {
      expect(labels(menu(permissions)).includes("Agents"), role).toBe(permissions.includes("members:manage"));
    }
  });

  it("shows a new agent's address and an example that does not hold the token", () => {
    const shown = renderToStaticMarkup(<NewAgent name="Helper" token="ozeno_agent_secret" address="https://erp.example/mcp" onCopy={none} onClose={none} />);
    expect(shown).toContain('value="https://erp.example/mcp"');
    const example = /<pre[^>]*>([\s\S]*)<\/pre>/.exec(shown)?.[1]?.replaceAll("&quot;", '"') ?? "";
    expect(JSON.parse(example)).toEqual({ mcpServers: { ozeno: { type: "http", url: "https://erp.example/mcp", headers: { Authorization: "Bearer ${OZENO_AGENT_TOKEN}" } } } });
    expect(shown.match(/ozeno_agent_secret/g)).toHaveLength(1);
  });
});
