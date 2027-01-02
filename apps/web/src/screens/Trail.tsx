import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { formatAmount } from "@ozeno/zenui";
import { addNote, ApiError, fetchTrail, removeNote, type ChainKind, type TrailDto, type TrailFilter, type TrailLineDto, type TrailNoteDto, type TrailProposalDto, type TrailRunDto, type TrailWhoDto } from "../api";
import { statusOf } from "../status";
import { Button } from "../ui/Button";
import { Choice } from "../ui/Choice";
import { Field } from "../ui/Field";
import { StateMark } from "../ui/StateMark";
import { moment, type ScreenProps } from "./shared";

/**
 * The Trail of a record (specs/record-page.spec.md §4): what happened to it and to the documents that
 * belong to it, newest first. The server says what happened and to whom it may be shown; the words
 * are here. It approves nothing: a proposal is opened and decided on its own page.
 */

type Links = Pick<ScreenProps, "openRecord" | "mayOpenRecord">;

const FILTERS: Readonly<Record<TrailFilter, string>> = { all: "All", people: "People", agents: "Agents", ledger: "Ledger" };
const NOTE_LENGTH = 2000;

export function whoOf(who: TrailWhoDto): string {
  switch (who.type) {
    case "person":
      return who.email;
    case "former":
      return "A former member";
    case "system":
      return "Ozeno";
    case "agent":
      return "An agent";
  }
}

/** What a run did, in words. */
export function sentenceOf(run: TrailRunDto): string {
  const document = run.document === "bill" ? "Bill" : "Invoice";
  switch (run.what) {
    case "order_created":
      return "Order created";
    case "order_status":
      return run.status === undefined ? "Order changed" : `Order ${statusOf(run.record === "purchase_order" ? "purchaseOrder" : "salesOrder", run.status).word.toLowerCase()}`;
    case "delivered":
      return run.line === undefined ? "Goods delivered" : `Line ${run.line} delivered`;
    case "received":
      return run.line === undefined ? "Goods received" : `Line ${run.line} received`;
    case "order_invoiced":
      return "Order invoiced";
    case "bill_matched":
      return "Bill matched to the order";
    case "document_created":
      return `${document} created`;
    case "document_posted":
      return `${document} posted`;
    case "document_voided":
      return `${document} voided`;
    case "payment":
      return run.document === "bill" ? "Payment paid" : "Payment received";
    case "payment_reversed":
      return "Payment reversed";
    case "changed":
      return "Changed";
  }
}

function Run({ run, openRecord, mayOpenRecord }: { readonly run: TrailRunDto } & Links) {
  const details = [
    run.document !== undefined && run.number !== undefined ? `${run.document === "bill" ? "Bill" : "Invoice"} ${run.number}` : undefined,
    run.amount === undefined ? undefined : `${run.amount.currency} ${formatAmount(run.amount.minorUnits, run.amount.scale)}`,
  ].filter((detail) => detail !== undefined);
  return (
    <li>
      <span className="oz-trail-what">
        <strong>{sentenceOf(run)}</strong>
        {/* The seal is earned: the ledger holds an entry this run posted. */}
        {run.posted && <StateMark state="posted" />}
      </span>
      {details.length > 0 && <span className="tabular-nums">{details.join(", ")}</span>}
      <span className="oz-muted">
        {run.proposal === undefined ? whoOf(run.by) : `Proposed by ${run.proposal.agent}, approved by ${whoOf(run.by)}`}, {moment(run.at)}
      </span>
      {(run.entryId !== undefined && mayOpenRecord("journal_entry")) || (run.proposal !== undefined && mayOpenRecord("proposal")) ? (
        <span className="oz-trail-links">
          {run.entryId !== undefined && mayOpenRecord("journal_entry") && (
            <Button kind="link" aria-label={`Open the journal entry of: ${sentenceOf(run)}, ${moment(run.at)}`} onClick={() => openRecord("journal_entry", run.entryId!)}>
              Open entry
            </Button>
          )}
          {run.proposal !== undefined && mayOpenRecord("proposal") && (
            <Button kind="link" aria-label={`Open the proposal of: ${sentenceOf(run)}, ${moment(run.at)}`} onClick={() => openRecord("proposal", run.proposal!.id)}>
              Open proposal
            </Button>
          )}
        </span>
      ) : null}
    </li>
  );
}

const DECIDED: Readonly<Record<Exclude<TrailProposalDto["status"], "pending">, string>> = { rejected: "Proposal rejected", withdrawn: "Proposal withdrawn", expired: "Proposal expired" };

function Proposal({ proposal, openRecord, mayOpenRecord }: { readonly proposal: TrailProposalDto } & Links) {
  if (proposal.status !== "pending") {
    // Decided without a change to the books: a plain line where it was submitted.
    return (
      <li>
        <span className="oz-trail-what">
          <strong>{DECIDED[proposal.status]}</strong>
        </span>
        <span>{proposal.title}</span>
        <span className="oz-muted">
          {proposal.agent}, {moment(proposal.at)}
        </span>
      </li>
    );
  }
  return (
    <li className="oz-proposed oz-trail-proposal">
      <span className="oz-trail-what">
        <StateMark state="proposed" />
        <strong>{proposal.title}</strong>
      </span>
      {proposal.subject !== null && <span>{proposal.subject}</span>}
      {proposal.reason !== null && (
        <span>
          <q className="oz-quote">{proposal.reason}</q>
          <small className="oz-muted"> Written by {proposal.agent}. Not checked by Ozeno.</small>
        </span>
      )}
      <span className="oz-muted">
        {proposal.agent}, {moment(proposal.at)}
      </span>
      {mayOpenRecord("proposal") && (
        <span className="oz-trail-links">
          <Button aria-label={`Review the proposal: ${proposal.title}`} onClick={() => openRecord("proposal", proposal.id)}>
            Review
          </Button>
        </span>
      )}
    </li>
  );
}

interface Removal {
  /** The note that "Remove" was pressed on. It is removed only after the question is answered. */
  readonly asking: string | null;
  readonly busy: boolean;
  readonly onAsk: (note: TrailNoteDto | null) => void;
  readonly onRemove: (note: TrailNoteDto) => void;
}

function Note({ note, asking, busy, onAsk, onRemove }: { readonly note: TrailNoteDto } & Removal) {
  return (
    <li>
      {note.removed ? <span className="oz-muted">Note removed</span> : <span className="oz-trail-note">{note.body}</span>}
      <span className="oz-muted">
        {whoOf(note.by)}, {moment(note.at)}
      </span>
      {note.mayRemove &&
        (asking === note.id ? (
          <span className="oz-trail-links" role="group" aria-label="Remove this note for good?">
            <span>Remove this note for good? Its text is deleted.</span>
            <Button kind="danger" disabled={busy} onClick={() => onRemove(note)}>
              Remove note
            </Button>
            <Button disabled={busy} onClick={() => onAsk(null)}>
              Keep it
            </Button>
          </span>
        ) : (
          <span className="oz-trail-links">
            <Button kind="link" stop disabled={busy} aria-label={`Remove the note of ${whoOf(note.by)}, ${moment(note.at)}: ${(note.body ?? "").slice(0, 60)}`} onClick={() => onAsk(note)}>
              Remove
            </Button>
          </span>
        ))}
    </li>
  );
}

/** The lines, given the answer. */
export function TrailLines({ lines, asking, busy, onAsk, onRemove, ...links }: { readonly lines: readonly TrailLineDto[] } & Removal & Links) {
  return (
    <ol className="oz-trail-lines">
      {lines.map((line): ReactNode => {
        switch (line.kind) {
          case "run":
            return <Run key={line.seq} run={line} {...links} />;
          case "proposal":
            return <Proposal key={line.seq} proposal={line} {...links} />;
          case "note":
            return <Note key={line.seq} note={line} asking={asking} busy={busy} onAsk={onAsk} onRemove={onRemove} />;
        }
      })}
    </ol>
  );
}

interface TrailViewProps extends Links, Omit<Removal, "onRemove"> {
  readonly noun: string;
  readonly show: TrailFilter;
  /** Null until the first answer. */
  readonly trail: TrailDto | null;
  readonly failed: boolean;
  readonly draft: string;
  readonly error: string | undefined;
  /** What just happened, for a screen reader. */
  readonly said: string;
  readonly onShow: (show: TrailFilter) => void;
  readonly onDraft: (draft: string) => void;
  readonly onWrite: () => void;
  readonly onRemove: (note: TrailNoteDto) => void;
  readonly onOlder: () => void;
  readonly onAgain: () => void;
}

/** The section, given everything it shows. It holds no state. */
export function TrailView({ noun, show, trail, failed, draft, error, said, busy, asking, onShow, onDraft, onWrite, onAsk, onRemove, onOlder, onAgain, ...links }: TrailViewProps) {
  return (
    <section className="oz-trail" aria-labelledby="oz-trail-title">
      <h2 id="oz-trail-title" className="oz-section">
        Trail
      </h2>
      {trail?.mayWrite === true && (
        <form
          className="oz-trail-write"
          onSubmit={(event) => {
            event.preventDefault();
            onWrite();
          }}
        >
          <Field label="Write a note" help={`Everyone who can open this ${noun} can read it.`} {...(error === undefined ? {} : { error })}>
            {(control) => <textarea {...control} rows={3} maxLength={NOTE_LENGTH} value={draft} onChange={(event) => onDraft(event.target.value)} />}
          </Field>
          <div>
            <Button type="submit" disabled={busy}>
              Add note
            </Button>
          </div>
        </form>
      )}
      {trail?.mayWrite !== true && error !== undefined && <p role="alert">{error}</p>}
      <Choice label="Show in the trail" options={FILTERS} value={show} onChange={onShow} />
      {failed ? (
        <p>
          The trail could not be loaded. <Button kind="link" onClick={onAgain}>Try again</Button>
        </p>
      ) : trail === null ? (
        <p className="oz-muted">Loading…</p>
      ) : trail.lines.length === 0 ? (
        <p className="oz-muted">{show === "all" ? "Nothing has happened yet." : `Nothing under ${FILTERS[show]}.`}</p>
      ) : (
        <>
          <TrailLines lines={trail.lines} asking={asking} busy={busy} onAsk={onAsk} onRemove={onRemove} {...links} />
          {trail.older && (
            <div>
              <Button disabled={busy} onClick={onOlder}>
                Show older
              </Button>
            </div>
          )}
        </>
      )}
      <p className="oz-sr" role="status">
        {said}
      </p>
    </section>
  );
}

interface TrailProps extends Links {
  readonly kind: ChainKind;
  readonly id: string;
  /** What the page calls its record, such as "order": it is in the line under the note field. */
  readonly noun: string;
  /** Changes when the record may have changed, as for the strip. */
  readonly version: unknown;
}

const problem = (error: unknown, fallback: string): string => (error instanceof ApiError ? error.message : fallback);

export function Trail({ kind, id, noun, version, ...links }: TrailProps) {
  const [show, setShow] = useState<TrailFilter>("all");
  const [trail, setTrail] = useState<TrailDto | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  /** The note that "Remove" was pressed on. */
  const [removing, setRemoving] = useState<string | null>(null);
  const [said, setSaid] = useState("");
  /** Only the answer to the latest question is shown. */
  const asked = useRef(0);

  useEffect(() => {
    const mine = ++asked.current;
    setFailed(false);
    fetchTrail(kind, id, show).then(
      (loaded) => mine === asked.current && setTrail(loaded),
      () => mine === asked.current && setFailed(true),
    );
  }, [kind, id, show, version, attempt]);

  const again = useCallback(() => setAttempt((count) => count + 1), []);

  async function older(): Promise<void> {
    const last = trail?.lines.at(-1);
    if (trail === null || last === undefined) {
      return;
    }
    const mine = ++asked.current;
    setBusy(true);
    try {
      const more = await fetchTrail(kind, id, show, last.seq);
      if (mine === asked.current) {
        setTrail({ ...more, lines: [...trail.lines, ...more.lines] });
        setSaid(`${more.lines.length} older ${more.lines.length === 1 ? "line" : "lines"} shown`);
      }
    } catch (caught) {
      setError(problem(caught, "The older lines could not be loaded. Try again."));
    } finally {
      setBusy(false);
    }
  }

  async function write(): Promise<void> {
    if (draft.trim() === "") {
      setError("Write a note first.");
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      await addNote(kind, id, draft);
      setDraft("");
      setSaid("Note added");
      again();
    } catch (caught) {
      setError(problem(caught, "The note could not be added. Try again."));
    } finally {
      setBusy(false);
    }
  }

  async function remove(note: TrailNoteDto): Promise<void> {
    setBusy(true);
    setError(undefined);
    try {
      await removeNote(kind, id, note.id);
      setRemoving(null);
      setSaid("Note removed");
      again();
    } catch (caught) {
      setError(problem(caught, "The note could not be removed. Try again."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <TrailView
      {...links}
      noun={noun}
      show={show}
      trail={trail}
      failed={failed}
      draft={draft}
      error={error}
      said={said}
      busy={busy}
      asking={removing}
      onShow={setShow}
      onDraft={setDraft}
      onWrite={() => void write()}
      onAsk={(note) => setRemoving(note?.id ?? null)}
      onRemove={(note) => void remove(note)}
      onOlder={() => void older()}
      onAgain={again}
    />
  );
}
