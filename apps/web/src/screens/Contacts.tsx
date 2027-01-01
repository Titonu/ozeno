import { useState } from "react";
import { newId, runAction, type PartyDto } from "../api";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { FormPage } from "../ui/FormPage";
import { LedgerTable } from "../ui/LedgerTable";
import { ActiveField, activeWord, changedFields, type ScreenProps } from "./shared";

const KINDS = { organization: "Company", person: "Person" } as const;

/** Customers and suppliers. One contact can be both. */
export function Contacts({ data, can, onSaved }: ScreenProps) {
  const [open, setOpen] = useState<PartyDto | "new" | null>(null);
  // Sales and purchasing have the same action under their own permission.
  const area = can("crm:write") ? "crm" : can("purchase:write") ? "purchase" : null;
  if (open !== null && area !== null) {
    return <ContactForm contact={open === "new" ? null : open} area={area} onSaved={onSaved} onClose={() => setOpen(null)} />;
  }
  return (
    <>
      <div className="oz-section-head">
        <h1 className="oz-title">Contacts</h1>
        {area !== null && (
          <Button kind="main" onClick={() => setOpen("new")}>
            New contact
          </Button>
        )}
      </div>
      <LedgerTable
        label="Contacts"
        rows={[...data.parties].sort((a, b) => a.name.localeCompare(b.name))}
        rowKey={(contact) => contact.id}
        empty="No contacts yet. Add the people and companies you sell to and buy from."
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
                    <Button aria-label={`Edit ${contact.name}`} onClick={() => setOpen(contact)}>
                      Edit
                    </Button>
                  ),
                },
              ]),
        ]}
      />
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
