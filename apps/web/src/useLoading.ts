/** React over loading.ts. The logic is there. */
import { useEffect, useMemo, useRef, useState } from "react";
import { createList, createLoader, emptyList, type List, type ListState, type Loaded, type Loader, type ReadPage } from "./loading";

/**
 * One section. `deps` name what is read: when one changes, the old value goes at once.
 * `version` counts saves: when it changes, the value is read again and stays meanwhile.
 */
export function useLoaded<T>(read: () => Promise<T>, deps: readonly unknown[], version = 0): { readonly state: Loaded<T>; readonly reload: () => void } {
  const key = useMemo(() => ({}), deps);
  const [held, setHeld] = useState<{ readonly key: object; readonly state: Loaded<T> }>({ key, state: { status: "loading" } });
  const latestRead = useRef(read);
  latestRead.current = read;
  const loader = useRef<Loader | null>(null);
  const seen = useRef(version);

  useEffect(() => {
    const made = createLoader(
      () => latestRead.current(),
      (state: Loaded<T>) => setHeld({ key, state }),
    );
    loader.current = made;
    seen.current = version;
    made.load();
    return made.dispose;
  }, [key]);

  useEffect(() => {
    if (seen.current === version) return;
    seen.current = version;
    loader.current?.load();
  }, [version]);

  return { state: held.key === key ? held.state : { status: "loading" }, reload: () => loader.current?.load() };
}

/**
 * A long list. A changed `query` starts again from the first page; a changed `version` reloads what is shown.
 * Queries are compared by their JSON. A changed company needs a new `key` on the page.
 */
export function useList<Row, Query, Total = never>(
  readPage: ReadPage<Row, Query, Total>,
  query: Query,
  version: number,
): { readonly state: ListState<Row, Query, Total>; readonly more: () => void; readonly retry: () => void } {
  const [state, setState] = useState(() => emptyList<Row, Query, Total>(query, true));
  const latestRead = useRef(readPage);
  latestRead.current = readPage;
  const list = useRef<List<Query> | null>(null);
  const seen = useRef(version);

  useEffect(() => {
    const made = createList<Row, Query, Total>((q, page) => latestRead.current(q, page), setState);
    list.current = made;
    seen.current = version;
    return made.dispose;
  }, []);

  useEffect(() => {
    list.current?.load(query);
  }, [JSON.stringify(query)]);

  useEffect(() => {
    if (seen.current === version) return;
    seen.current = version;
    list.current?.reload();
  }, [version]);

  return { state, more: () => list.current?.more(), retry: () => list.current?.retry() };
}
