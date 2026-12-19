import { createContext, useCallback, useState } from 'react';
import type { MatrixEvent } from 'matrix-js-sdk';

type ReportHeldFraming = (event: MatrixEvent, framed: boolean | undefined) => void;

export const HeldInlineCanvasFramingContext = createContext<ReportHeldFraming | undefined>(
  undefined
);

/** Only mounted hosts whose displayed framing differs from the latest revision need an override. */
export function useHeldInlineCanvasFraming() {
  const [heldFraming, setHeldFraming] = useState<ReadonlyMap<MatrixEvent, boolean>>(
    () => new Map()
  );
  const reportHeldFraming = useCallback<ReportHeldFraming>((event, framed) => {
    setHeldFraming((current) => {
      if (current.get(event) === framed) return current;
      const next = new Map(current);
      if (framed === undefined) next.delete(event);
      else next.set(event, framed);
      return next;
    });
  }, []);
  return { heldFraming, reportHeldFraming };
}
