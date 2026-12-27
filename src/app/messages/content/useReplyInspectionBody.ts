import { useContext, useLayoutEffect, useRef, type RefObject } from 'react';
import { useOptionalMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { ToolCallMessageContext } from '../agent-run/toolCallStatus';

export const hasOpenJobInspection = (body: HTMLDivElement | null | undefined): boolean =>
  !!body?.querySelector('[data-shell-job-details]:not([hidden])');

/** Keep a reader's mounted inspection while a sidecar temporarily replaces its tool markers. */
export function useReplyInspectionBody(
  bodyRef: RefObject<HTMLDivElement | null>,
  content: Record<string, unknown>,
  previewPending: boolean
): Record<string, unknown> {
  const mx = useOptionalMatrixClient();
  const scope = useContext(ToolCallMessageContext)?.jobScope;
  const identity = mx && scope ? JSON.stringify([mx.getUserId(), scope]) : undefined;
  const committed = useRef<{ mx: typeof mx; identity: string; body: typeof content }>(undefined);
  const before = committed.current;
  // A preview does not say that a job changed. As soon as hydration settles, its body wins and
  // the disclosure's job key decides whether it remains open.
  const body =
    previewPending &&
    before &&
    before.mx === mx &&
    before.identity === identity &&
    hasOpenJobInspection(bodyRef.current)
      ? before.body
      : content;
  useLayoutEffect(() => {
    committed.current = identity ? { mx, identity, body } : undefined;
  }, [mx, identity, body]);
  return body;
}
