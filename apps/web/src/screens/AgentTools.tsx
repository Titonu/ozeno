import type { McpToolDto } from "../api";
import { inWords } from "../status";
import { LedgerTable } from "../ui/LedgerTable";

export function AgentTools({ tools }: { readonly tools: readonly McpToolDto[] }) {
  return (
    <>
      <h1 className="oz-title">Agent tools</h1>
      <LedgerTable
        label="Agent tools"
        rows={tools}
        rowKey={(tool) => tool.name}
        empty="No tools yet."
        columns={[
          { head: "Tool", cell: (tool) => <code>{tool.name}</code> },
          { head: "Works on", cell: (tool) => inWords(tool.resource) },
          { head: "Permission needed", cell: (tool) => inWords(tool.requiredAction) },
        ]}
      />
    </>
  );
}
