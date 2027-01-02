import { Fragment } from "react";

export type WorkspaceId = "today" | "approvals" | "accounting" | "sales" | "inventory" | "purchasing" | "contacts" | "reports" | "settings" | "agents" | "members";
export type GroupId = "work" | "setup" | "people";

export interface Workspace {
  readonly id: WorkspaceId;
  readonly label: string;
  readonly group: GroupId;
  /** Any one of these permissions lets a person see it; null means any signed-in user. */
  readonly permissions: readonly string[] | null;
}

/** The kinds of work, in menu order. The name is read out, never shown. */
export const GROUPS: readonly { readonly id: GroupId; readonly name: string }[] = [
  { id: "work", name: "Work" },
  { id: "setup", name: "Setup" },
  { id: "people", name: "People" },
];

/** Every page, in menu order within its group. */
export const WORKSPACES: readonly Workspace[] = [
  { id: "today", label: "Today", group: "work", permissions: null },
  // What it takes to run an action, so to approve one. Someone who can only read has nothing to decide.
  { id: "approvals", label: "Approvals", group: "work", permissions: ["crm:write", "crm:invoice", "purchase:receive", "purchase:write", "inventory:write", "accounting:write"] },
  { id: "accounting", label: "Accounting", group: "work", permissions: ["accounting:read"] },
  { id: "sales", label: "Sales", group: "work", permissions: ["crm:read"] },
  { id: "inventory", label: "Inventory", group: "work", permissions: ["inventory:read"] },
  { id: "purchasing", label: "Purchasing", group: "work", permissions: ["purchase:read"] },
  { id: "contacts", label: "Contacts", group: "work", permissions: ["crm:read", "purchase:read", "accounting:read"] },
  // Every report needs at least one of these.
  { id: "reports", label: "Reports", group: "work", permissions: ["accounting:read", "crm:read"] },
  { id: "settings", label: "Settings", group: "setup", permissions: ["accounting:write"] },
  { id: "agents", label: "Agents", group: "people", permissions: ["members:manage"] },
  { id: "members", label: "Members", group: "people", permissions: ["members:manage"] },
];

export const mayOpen = (page: Workspace, can: (permission: string) => boolean): boolean => page.permissions === null || page.permissions.some(can);

interface MenuProps {
  readonly can: (permission: string) => boolean;
  readonly active: WorkspaceId;
  /** How many proposals wait, such as "2" or "50+"; empty when none do. */
  readonly waiting: string;
  readonly onOpen: (id: WorkspaceId) => void;
}

/** The pages a person may open, by kind of work, with a line between the kinds. */
export function Menu({ can, active, waiting, onOpen }: MenuProps) {
  const groups = GROUPS.map((group) => ({ ...group, pages: WORKSPACES.filter((page) => page.group === group.id && mayOpen(page, can)) })).filter((group) => group.pages.length > 0);
  return (
    <div className="oz-menu">
      {groups.map((group, index) => (
        <Fragment key={group.id}>
          {index > 0 && <hr className="oz-menu-line" />}
          <div role="group" aria-label={group.name} className="oz-menu-group">
            {group.pages.map((page) => (
              <button key={page.id} type="button" className="oz-nav" aria-current={active === page.id ? "page" : undefined} onClick={() => onOpen(page.id)}>
                {page.label}
                {page.id === "approvals" && waiting !== "" && (
                  <span className="tabular-nums">
                    {waiting}
                    <span className="oz-sr"> waiting</span>
                  </span>
                )}
              </button>
            ))}
          </div>
        </Fragment>
      ))}
    </div>
  );
}
