import { useState } from "react";
import { fetchContacts, newId, runAction, type ContactsQuery, type PartyDto } from "../api";
import { errorText, UNREACHABLE } from "../errors";
import type { ListState } from "../loading";
import { useList } from "../useLoading";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { FormPage } from "../ui/FormPage";
import { LedgerTable } from "../ui/LedgerTable";
import { Notice } from "../ui/Notice";
import { ActiveField, activeWord, changedFields, type MovedProps, type ScreenProps } from "./shared";

const KINDS = { organization: "Company", person: "Person" } as const;

/** Customers and suppliers. One contact can be both. */
export function Contacts({ can, onSaved, version }: MovedProps) {
  const [open, setOpen] = useState<PartyDto | "new" | null>(null);
  const [search, setSearch] = useState("");
  const typed = search.trim();
  const list = useList(fetchContacts, typed === "" ? {} : { search: typed }, version);
  // Sales and purchasing have the same action under their own permission.
  const area = can("crm:write") ? "crm" : can("purchase:write") ? "purchase" : null;
  if (open !== null && area !== null) {
    return <ContactForm contact={open === "new" ? null : open} area={area} onSaved={onSaved} onClose={() => setOpen(null)} />;
  }
  return (
    <ContactsView
      state={list.state}
      search={search}
      area={area}
      onSearch={setSearch}
      onNew={() => setOpen("new")}
      onEdit={setOpen}
      onMore={list.more}
      onRetry={list.retry}
    />
  );
}

interface ContactsViewProps {
  readonly state: ListState<PartyDto, ContactsQuery>;
  readonly search: string;
  /** Null for someone who may not change contacts. */
  readonly area: string | null;
  readonly onSearch: (text: string) => void;
  readonly onNew: () => void;
  readonly onEdit: (contact: PartyDto) => void;
  readonly onMore: () => void;
  readonly onRetry: () => void;
}

/** The page with no state of its own, so that a test can draw it in any state. Rows keep the server's order. */
export function ContactsView({ state, search, area, onSearch, onNew, onEdit, onMore, onRetry }: ContactsViewProps) {
  const { rows, loaded, loading, loadingMore, hasMore, failed } = state;
  return (
    <>
      <div className="oz-section-head">
        <h1 className="oz-title">Contacts</h1>
        {area !== null && <Button onClick={onNew}>New contact</Button>}
      </div>
      <div className="oz-form">
        <Field label="Search contacts">{(control) => <input {...control} type="search" maxLength={200} value={search} onChange={(e) => onSearch(e.target.value)} />}</Field>
      </div>
      {loaded && (
        <LedgerTable
          label="Contacts"
          rows={rows}
          rowKey={(contact) => contact.id}
          empty={state.query?.search === undefined ? "No contacts yet. Add the people and companies you sell to and buy from." : "No contacts match."}
          columns={[
            { head: "Name", cell: (contact) => contact.name },
            { head: "Type", cell: (contact) => KINDS[contact.kind] },
            { head: "Email", cell: (contact) => contact.email ?? "None" },
            { head: "Phone", cell: (contact) => contact.phone ?? "None" },
            { head: "Status", cell: (contact) => activeWord(contact.isActive) },
            ...(area === null
              ? []
              : [
                  {
                    head: "Action",
                    cell: (contact: PartyDto) => (
                      <Button kind="link" aria-label={`Edit ${contact.name}`} onClick={() => onEdit(contact)}>
                        Edit
                      </Button>
                    ),
                  },
                ]),
          ]}
        />
      )}
      {!loaded && failed === undefined && <p className="oz-muted">Loading…</p>}
      {failed !== undefined && (
        <>
          <Notice state="stopped" title={failed.during === "more" ? "More contacts could not be loaded" : "The contacts could not be loaded"} detail={errorText(failed.error, UNREACHABLE)} />
          <div className="oz-actions">
            <Button onClick={onRetry}>Try again</Button>
          </div>
        </>
      )}
      {hasMore && failed === undefined && (
        <div className="oz-actions">
          <Button disabled={loading || loadingMore} onClick={onMore}>
            {loadingMore ? "Loading…" : "Show more"}
          </Button>
        </div>
      )}
    </>
  );
}

function ContactForm({ contact, area, onSaved, onClose }: { readonly contact: PartyDto | null; readonly area: string; readonly onClose: () => void } & Pick<ScreenProps, "onSaved">) {
  const [id] = useState(newId);
  const [kind, setKind] = useState<PartyDto["kind"]>(contact?.kind ?? "organization");
  const [name, setName] = useState(contact?.name ?? "");
  const [email, setEmail] = useState(contact?.email ?? "");
  const [phone, setPhone] = useState(contact?.phone ?? "");
  const [isActive, setIsActive] = useState(contact?.isActive ?? true);

  const save = async () => {
    if (contact === null) {
      await runAction(`${area}.contact.create`, { id, kind, name, ...(email.trim() === "" ? {} : { email: email.trim() }), ...(phone.trim() === "" ? {} : { phone }) });
      return;
    }
    const changes = changedFields(
      { name: contact.name, email: contact.email ?? null, phone: contact.phone ?? null, isActive: contact.isActive },
      { name: name.trim(), email: email.trim() || null, phone: phone.trim() || null, isActive },
    );
    if (changes !== null) {
      await runAction(`${area}.contact.update`, { contactId: contact.id, ...changes });
    }
  };

  return (
    <FormPage
      title={contact === null ? "New contact" : `Edit ${contact.name}`}
      action={contact === null ? "Add contact" : "Save changes"}
      save={save}
      onSaved={() => onSaved(contact === null ? `${name.trim()} added` : `${name.trim()} saved`)}
      onClose={onClose}
    >
      {(error) => (
        <>
          {contact === null && (
            <Field label="Type" {...error("kind")}>
              {(control) => (
                <select {...control} value={kind} onChange={(e) => setKind(e.target.value as PartyDto["kind"])}>
                  {Object.entries(KINDS).map(([value, word]) => (
                    <option key={value} value={value}>
                      {word}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          )}
          <Field label="Name" {...error("name")}>
            {(control) => <input {...control} required autoFocus maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />}
          </Field>
          <Field label="Email (optional)" {...error("email")}>
            {(control) => <input {...control} type="email" maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} />}
          </Field>
          <Field label="Phone (optional)" {...error("phone")}>
            {(control) => <input {...control} type="tel" maxLength={40} value={phone} onChange={(e) => setPhone(e.target.value)} />}
          </Field>
          {contact !== null && <ActiveField help="An inactive contact cannot be used on new documents." value={isActive} onChange={setIsActive} {...error("isActive")} />}
        </>
      )}
    </FormPage>
  );
}
