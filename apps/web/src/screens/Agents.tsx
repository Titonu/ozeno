import { useCallback, useEffect, useState, type FormEvent } from "react";
import { createAgent, fetchAgents, revokeAgent, type AgentDto, type McpToolDto } from "../api";
import { ACTION_UNCERTAIN, errorText, UNREACHABLE } from "../errors";
import { inWords } from "../status";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { LedgerTable } from "../ui/LedgerTable";
import { moment } from "./shared";

/** What an agent may hold, in the server's list. It never writes: "propose" is all it can do. */
export const AGENT_PERMISSIONS: readonly (readonly [permission: string, label: string])[] = [
  ["crm:read", "Read sales"],
  ["crm:write", "Propose sales changes"],
  ["crm:invoice", "Propose sales invoices"],
  ["accounting:read", "Read accounting and costs"],
  ["accounting:write", "Propose accounting changes"],
  ["purchase:read", "Read purchasing"],
  ["purchase:write", "Propose purchasing changes"],
  ["purchase:receive", "Propose goods receipts"],
  ["inventory:read", "Read inventory"],
  ["inventory:write", "Propose inventory changes"],
];
const LABELS = new Map(AGENT_PERMISSIONS);

/** Owner-only: the agents that may propose changes in this company, and their one-time tokens. */
export function Agents({ tools, onError, onDone }: { readonly tools: readonly McpToolDto[]; readonly onError: (text: string) => void; readonly onDone: (text: string) => void }) {
  const [agents, setAgents] = useState<readonly AgentDto[]>([]);
  const [name, setName] = useState("");
  const [permissions, setPermissions] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<{ readonly id: string; readonly name: string; readonly token: string } | null>(null);

  const load = useCallback(async () => {
    try {
      setAgents((await fetchAgents()).agents);
    } catch (err) {
      onError(errorText(err, UNREACHABLE));
    }
  }, [onError]);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (done: string, action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await action();
      onDone(done);
      await load();
    } catch (err) {
      onError(errorText(err, ACTION_UNCERTAIN));
    } finally {
      setBusy(false);
    }
  };

  const create = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const agentName = name.trim();
    void run(`${agentName} created`, async () => {
      setCreated({ name: agentName, ...(await createAgent(agentName, [...permissions])) });
      setName("");
      setPermissions(new Set());
    });
  };

  const revoke = (agent: AgentDto) =>
    void run(`${agent.name} revoked`, async () => {
      await revokeAgent(agent.id);
      setCreated((shown) => (shown?.id === agent.id ? null : shown));
    });

  const copy = async (token: string) => {
    try {
      await navigator.clipboard.writeText(token);
      onDone("Token copied");
    } catch {
      // Browsers offer no clipboard to a page served over plain HTTP.
      onError("The browser did not allow copying. Select the token and copy it yourself.");
    }
  };

  const toggle = (permission: string, on: boolean) =>
    setPermissions((held) => {
      const next = new Set(held);
      if (on) {
        next.add(permission);
      } else {
        next.delete(permission);
      }
      return next;
    });

  return (
    <>
      <div>
        <h1 className="oz-title">Agents</h1>
        <p className="oz-muted">An agent reads and proposes. Nothing it proposes is saved until a person approves it.</p>
      </div>
      {created !== null && (
        <div className="oz-link">
          <Field label={`Token for ${created.name}, valid for 90 days`} help="The agent sends it as a Bearer token. Ozeno shows it only once.">
            {(control) => <input {...control} className="oz-code" readOnly value={created.token} onFocus={(e) => e.target.select()} />}
          </Field>
          <div className="oz-actions">
            <Button onClick={() => void copy(created.token)}>Copy token</Button>
            <Button onClick={() => setCreated(null)}>Done</Button>
          </div>
        </div>
      )}
      <LedgerTable
        label="Agents"
        rows={agents}
        rowKey={(agent) => agent.id}
        empty="No agents yet."
        columns={[
          { head: "Name", cell: (agent) => agent.name },
          { head: "Status", cell: (agent) => inWords(agent.status) },
          {
            head: "Action",
            cell: (agent) =>
              agent.status === "active" && (
                <Button kind="danger" disabled={busy} aria-label={`Revoke ${agent.name}`} onClick={() => revoke(agent)}>
                  Revoke
                </Button>
              ),
          },
          { head: "Expires", cell: (agent) => moment(agent.expiresAt) },
          { head: "Created by", cell: (agent) => agent.createdBy },
          { head: "Permissions", wrap: true, cell: (agent) => agent.permissions.map((permission) => LABELS.get(permission) ?? permission).join(", ") },
        ]}
      />
      <section>
        <h2 className="oz-section">Create an agent</h2>
        <form className="oz-form" onSubmit={create}>
          <Field label="Name">{(control) => <input {...control} required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />}</Field>
          <fieldset className="oz-checks">
            <legend>Permissions</legend>
            {AGENT_PERMISSIONS.map(([permission, label]) => (
              <label key={permission}>
                <input type="checkbox" checked={permissions.has(permission)} onChange={(e) => toggle(permission, e.target.checked)} />
                {label}
              </label>
            ))}
          </fieldset>
          <p className="oz-muted">To propose a vendor bill, an agent needs both purchasing and accounting changes.</p>
          <div>
            <Button type="submit" kind="main" disabled={busy || permissions.size === 0}>
              Create agent
            </Button>
          </div>
        </form>
      </section>
      <section>
        <h2 className="oz-section">What agents can do</h2>
        <LedgerTable
          label="What agents can do"
          rows={tools}
          rowKey={(tool) => tool.name}
          empty="No tools yet."
          columns={[
            { head: "Tool", cell: (tool) => <code>{tool.name}</code> },
            { head: "Works on", cell: (tool) => inWords(tool.resource) },
            { head: "Permission needed", cell: (tool) => inWords(tool.requiredAction) },
          ]}
        />
      </section>
    </>
  );
}
