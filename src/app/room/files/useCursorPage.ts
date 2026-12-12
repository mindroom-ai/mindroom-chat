import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

type Load<T> = (
  cursor: string | null,
  signal: AbortSignal
) => Promise<{ items: T[]; next: string | null }>;
type Page<T> = { items: T[]; next: string | null; busy: boolean; error?: unknown };

/** A new loader or revision owns a new cursor chain. Never merge across chains. */
export function useCursorPage<T>(load: Load<T>, revision: number) {
  const scope = useMemo(() => ({ load, revision }), [load, revision]);
  const [result, setResult] = useState<{ scope: typeof scope; page: Page<T> }>();
  const page = result?.scope === scope ? result.page : { items: [], next: null, busy: true };
  const running = useRef<AbortController | null>(null);

  const fetchPage = useCallback(
    (cursor: string | null, items: T[]) => {
      if (running.current) return;
      const controller = new AbortController();
      running.current = controller;
      const update = (next: Page<T>) => {
        if (running.current === controller && !controller.signal.aborted)
          setResult({ scope, page: next });
      };
      update({ items, next: cursor, busy: true });
      void scope
        .load(cursor, controller.signal)
        .then(
          (data) => update({ items: [...items, ...data.items], next: data.next, busy: false }),
          (error: unknown) => update({ items, next: cursor, busy: false, error })
        )
        .finally(() => {
          if (running.current === controller) running.current = null;
        });
    },
    [scope]
  );

  useEffect(() => {
    fetchPage(null, []);
    return () => {
      running.current?.abort();
      running.current = null;
    };
  }, [fetchPage]);

  return {
    ...page,
    more: () => {
      if (!page.busy && (page.next !== null || page.error)) fetchPage(page.next, page.items);
    },
  };
}
