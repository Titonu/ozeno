import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ApiError, fetchDemo, startDemo, switchPerson, type Changed, type DemoDto } from "../api";
import { PEOPLE, PERSON_KEYS, resetMoment, timeLeft, type PersonKey } from "../demo";
import { errorText, UNREACHABLE } from "../errors";
import { inWords } from "../status";
import { onOtherTab, onTraffic, traffic } from "../traffic";
import { Button } from "../ui/Button";
import { Notice } from "../ui/Notice";
import { Login } from "./Login";

/** Said while a request waits to be sent again. Shows nothing otherwise. */
export function WaitingNotice() {
  const { waiting } = useSyncExternalStore(onTraffic, traffic, traffic);
  return waiting ? <Notice title="Too many requests. Trying again in a moment" /> : null;
}

/** An ordinary installation must not wait long for an answer about a demo it does not have. */
const ANSWER_WITHIN = 5_000;

/** The sign-in page: the five people on the public demo site, the password form everywhere else. */
export function SignIn({ onSignedIn }: { readonly onSignedIn: () => void }) {
  const [demo, setDemo] = useState<DemoDto | null | undefined>(undefined);
  useEffect(() => {
    let current = true;
    const settle = (found: DemoDto | null) => {
      if (current) {
        setDemo((held) => found ?? held ?? null);
      }
    };
    const timer = setTimeout(() => settle(null), ANSWER_WITHIN);
    fetchDemo()
      .then(settle, () => settle(null))
      .finally(() => clearTimeout(timer));
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, []);

  return <SignInView demo={demo} onSignedIn={onSignedIn} />;
}

/** `demo` is undefined until it is known, and null where there is none. */
export function SignInView({ demo, onSignedIn }: { readonly demo: DemoDto | null | undefined; readonly onSignedIn: () => void }) {
  if (demo === undefined) {
    return (
      <main className="oz-auth">
        <WaitingNotice />
        Loading…
      </main>
    );
  }
  return demo === null ? <Login onSignedIn={onSignedIn} /> : <ChoosePerson resetsAt={demo.resetsAt} onSignedIn={onSignedIn} />;
}

export function ChoosePerson({ resetsAt, onSignedIn }: { readonly resetsAt: string; readonly onSignedIn: () => void }) {
  const [starting, setStarting] = useState<PersonKey | null>(null);
  const [error, setError] = useState<string | null>(null);

  const start = async (as: PersonKey) => {
    setStarting(as);
    setError(null);
    try {
      await startDemo(as);
      onSignedIn();
    } catch (err) {
      setError(errorText(err, UNREACHABLE));
      setStarting(null);
    }
  };

  return (
    <main className="oz-auth oz-demo-start">
      <h1 className="oz-title">Try Ozeno as PT Kayu Raya</h1>
      <p>A teak furniture maker in Jepara, with four months of business in its books. Choose who you are. You can switch at any time.</p>
      <WaitingNotice />
      {error !== null && <Notice state="stopped" title={error} />}
      <ul className="oz-demo-people">
        {PERSON_KEYS.map((key) => (
          <li key={key}>
            <button type="button" className="oz-demo-person" disabled={starting !== null} onClick={() => void start(key)}>
              <strong>{starting === key ? "Opening the company…" : `${PEOPLE[key].name}, ${inWords(PEOPLE[key].role).toLowerCase()}`}</strong>
              <span className="oz-muted">{PEOPLE[key].does}</span>
            </button>
          </li>
        ))}
      </ul>
      <p className="oz-muted">Invented data. This company is yours until {resetMoment(resetsAt)}.</p>
    </main>
  );
}

interface BandProps {
  readonly person: PersonKey;
  /** Called once another session is open, or may be: as another person, or in a new company. */
  readonly onChanged: (said: string, unfinished: boolean) => void;
}

/** Above every page of a demo company: that it is one, who you are, when it goes, and how to become someone else. */
export function DemoBand({ person, onChanged }: BandProps) {
  const [resetsAt, setResetsAt] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const { full } = useSyncExternalStore(onTraffic, traffic, traffic);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** Read again once it has passed: a site whose reset failed stays up until the next one. */
  const passed = resetsAt !== null && now >= Date.parse(resetsAt);
  useEffect(() => {
    let current = true;
    // Without an answer the band only leaves the time out.
    fetchDemo().then((demo) => current && demo !== null && setResetsAt(demo.resetsAt), () => undefined);
    return () => {
      current = false;
    };
  }, [passed]);
  useEffect(() => {
    const clock = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(clock);
  }, []);

  const changed = useRef(onChanged);
  changed.current = onChanged;
  useEffect(() => onOtherTab(() => changed.current("Another tab changed the person or the company, so this one follows", false)), []);

  const change = async (said: string, open: () => Promise<Changed>) => {
    setBusy(true);
    setError(null);
    try {
      const { unfinished } = await open();
      onChanged(said, unfinished);
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
        setBusy(false);
      } else {
        // The answer was lost, so the browser may hold either session. The page finds out which.
        onChanged("The connection broke while the person changed. Check above who you are now", true);
      }
    }
  };

  return (
    <BandView
      person={person}
      left={resetsAt === null ? null : timeLeft(resetsAt, now)}
      full={full}
      busy={busy}
      error={error}
      onSwitch={(next) => void change(`You are now ${PEOPLE[next].name}`, () => switchPerson(next))}
      onFresh={() => void change("This is a new company, as it was on the first day", () => startDemo(person, true))}
    />
  );
}

interface BandViewProps {
  readonly person: PersonKey;
  readonly left: string | null;
  readonly full: boolean;
  readonly busy: boolean;
  readonly error: string | null;
  readonly startsOpen?: boolean;
  readonly onSwitch: (next: PersonKey) => void;
  readonly onFresh: () => void;
}

export function BandView({ person, left, full, busy, error, startsOpen = false, onSwitch, onFresh }: BandViewProps) {
  const [open, setOpen] = useState(startsOpen);
  const toggle = useRef<HTMLButtonElement>(null);
  const { name, role } = PEOPLE[person];

  return (
    <aside
      className="oz-demo-band"
      aria-label="Demo company"
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          setOpen(false);
          toggle.current?.focus();
        }
      }}
    >
      <div className="oz-demo-line">
        <span className="oz-demo-mark">
          {/* A tag with its hole: no state of a record has this shape. */}
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M1.8 8 6 2.6h8.2v10.8H6Z" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
            <circle cx="7.4" cy="8" r="1.1" fill="currentColor" />
          </svg>
          Demo company
        </span>
        <span>
          <span className="oz-demo-dot">· </span>you are {name}, {inWords(role).toLowerCase()}
          {left !== null && <span className="tabular-nums"> · resets in {left}</span>}
        </span>
        <button ref={toggle} type="button" className="oz-act" aria-expanded={open} aria-controls="oz-demo-switch" onClick={() => setOpen(!open)}>
          Switch person
        </button>
      </div>
      <div id="oz-demo-switch" hidden={!open}>
        <ul className="oz-demo-others">
          {PERSON_KEYS.filter((key) => key !== person).map((key) => (
            <li key={key}>
              <Button disabled={busy} onClick={() => onSwitch(key)}>
                {PEOPLE[key].name}, {inWords(PEOPLE[key].role).toLowerCase()}
              </Button>
            </li>
          ))}
        </ul>
      </div>
      {error !== null && <Notice state="stopped" title={error} />}
      {full && (
        <div className="oz-demo-full">
          <Notice state="attention" title="This demo company is full. Start a new one" />
          <Button disabled={busy} onClick={onFresh}>
            {busy ? "Starting…" : "Start a new one"}
          </Button>
        </div>
      )}
    </aside>
  );
}
