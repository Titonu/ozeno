import type { ListState, ReadPage } from "../loading";
import { browserInWords, eventInWords, whoInWords, type SecurityEventDto } from "../security";
import { LedgerTable } from "../ui/LedgerTable";
import { ListRows } from "../ui/Sections";
import { useList } from "../useLoading";
import { moment } from "./shared";

type Query = Readonly<Record<string, never>>;
const EVERYTHING: Query = {};

/** What happened to sign-ins, members and agents of this company, for its owner. */
export function SecurityEvents({ read, version }: { readonly read: ReadPage<SecurityEventDto, Query>; readonly version: number }) {
  const { state, more, retry } = useList(read, EVERYTHING, version);
  return <SecurityEventsView state={state} onMore={more} onRetry={retry} />;
}

export function SecurityEventsView({ state, onMore, onRetry }: { readonly state: ListState<SecurityEventDto, Query>; readonly onMore: () => void; readonly onRetry: () => void }) {
  return (
    <section>
      <h2 className="oz-section">Security events</h2>
      <p className="oz-muted">Sign-ins, refusals, and changes to members and agents. For people who also work in another organisation, sign-ins and password events are left out.</p>
      <ListRows state={state} failedTitle="The security events could not be loaded" moreTitle="More events could not be loaded" onMore={onMore} onRetry={onRetry}>
        <LedgerTable
          label="Security events"
          rows={state.rows}
          rowKey={(event) => event.id}
          empty="No events yet."
          stack="rows"
          columns={[
            { head: "When", cell: (event) => moment(event.at) },
            { head: "What", wrap: true, cell: eventInWords },
            { head: "Who", wrap: true, cell: whoInWords },
            { head: "Address", cell: (event) => event.address ?? "" },
            { head: "Browser", wrap: true, cell: (event) => (event.userAgent === null ? "" : browserInWords(event.userAgent)) },
            { head: "Where", wrap: true, cell: (event) => event.route ?? "" },
          ]}
        />
      </ListRows>
    </section>
  );
}
