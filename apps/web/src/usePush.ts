import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, pushServer, removePushDevice } from "./api";
import { ACTION_UNCERTAIN, errorText } from "./errors";
import { endForNobody, obstacleOf, offerPutOff, putOffOffer, readStatus, thisBrowser, turnOn, type Obstacle, type PushDeviceDto, type PushScope } from "./push";

/** Notifications of one company on this device, as the account panel and Approvals show them. */
export interface PushControl {
  /** Why it cannot work in this browser. */
  readonly obstacle: Obstacle | null;
  readonly on: boolean;
  readonly others: readonly PushDeviceDto[];
  /** False after "Not now". */
  readonly offered: boolean;
  readonly busy: boolean;
  readonly failure: string | null;
  readonly turnOn: () => void;
  readonly turnOff: () => void;
  readonly remove: (id: string) => void;
  readonly putOff: () => void;
}

interface Read {
  readonly publicKey: string;
  readonly thisDevice: string | null;
  readonly others: readonly PushDeviceDto[];
}

const isRefusal = (error: unknown): boolean => error instanceof ApiError && error.status === 400 && error.fields["endpoint"] !== undefined;

/**
 * Tells the server each time the app opens, for whoever is signed in, that this browser is still in use. Null
 * while that is on its way, and where notifications are off. `person` is left out on the demo site. `belongs` is
 * false for a person who is in no company.
 */
export function usePush(person: string | undefined, belongs: boolean, scope: PushScope | undefined): PushControl | null {
  const [read, setRead] = useState<Read | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [refused, setRefused] = useState(false);
  const [offered, setOffered] = useState(() => !offerPutOff());
  const { tenantId, companyId } = scope ?? {};
  /** Goes up with every other person or company, so that a late answer is not shown as theirs. */
  const visit = useRef(0);

  const load = useCallback(async () => {
    const mine = visit.current;
    if (person !== undefined && !belongs) {
      await endForNobody(thisBrowser, pushServer).catch(() => undefined);
      return;
    }
    if (person === undefined || tenantId === undefined || companyId === undefined) {
      return;
    }
    // Without an answer nothing is shown: notifications are an extra, and the page works without them.
    const status = await readStatus(thisBrowser, pushServer, { tenantId, companyId }).catch(() => null);
    if (mine === visit.current) {
      setRead(status?.enabled === true ? status : null);
    }
  }, [person, belongs, tenantId, companyId]);

  useEffect(() => {
    visit.current += 1;
    setRead(null);
    setFailure(null);
    setBusy(false);
    void load();
  }, [load]);

  if (read === null || tenantId === undefined || companyId === undefined) {
    return null;
  }

  const change = async (work: () => Promise<string | null>) => {
    const mine = visit.current;
    setBusy(true);
    setFailure(null);
    const problem = await work().catch((error: unknown) => errorText(error, ACTION_UNCERTAIN));
    await load();
    if (mine === visit.current) {
      setFailure(problem);
      setBusy(false);
    }
  };
  const remove = (id: string) =>
    change(async () => {
      await removePushDevice(id).catch((error: unknown) => {
        // Gone already is what was asked for.
        if (!(error instanceof ApiError && error.status === 404)) {
          throw error;
        }
      });
      return null;
    });

  return {
    obstacle: refused ? "unsupported" : obstacleOf(thisBrowser.facts()),
    on: read.thisDevice !== null,
    others: read.others,
    offered,
    busy,
    failure,
    turnOn: () =>
      void change(async () => {
        const outcome = await turnOn(thisBrowser, pushServer, { tenantId, companyId }, read.publicKey, isRefusal).catch((error: unknown) => {
          if (error instanceof ApiError) {
            throw error;
          }
          return "failed" as const;
        });
        setRefused(outcome === "refused");
        return outcome === "failed" ? "This browser could not turn notifications on. Try again later." : null;
      }),
    turnOff: () => {
      if (read.thisDevice !== null) {
        void remove(read.thisDevice);
      }
    },
    remove: (id) => void remove(id),
    putOff: () => {
      putOffOffer();
      setOffered(false);
    },
  };
}
