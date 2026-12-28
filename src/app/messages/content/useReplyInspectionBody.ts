import { useContext, useLayoutEffect, useMemo, useRef, type RefObject } from 'react';
import { useOptionalMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { AI_RUN_METADATA_KEY, STREAM_STATUS_KEY } from '../../matrix/protocol/aiRun';
import { STREAM_STATUS_TS_KEY } from '../../matrix/protocol/editMetadata';
import { ToolCallMessageContext } from '../agent-run/toolCallStatus';

export const hasOpenJobInspection = (body: HTMLDivElement | null | undefined): boolean =>
  !!body?.querySelector('[data-shell-job-details]:not([hidden])');

/** Keep a reader's mounted inspection while a sidecar temporarily replaces its tool markers. */
export function useReplyInspectionBody(
  bodyRef: RefObject<HTMLDivElement | null>,
  content: Record<string, unknown>,
  terminalPreview: Record<string, unknown> | undefined
): Record<string, unknown> {
  const mx = useOptionalMatrixClient();
  const scope = useContext(ToolCallMessageContext)?.jobScope;
  const identity = mx && scope ? JSON.stringify([mx.getUserId(), scope]) : undefined;
  const committed = useRef<{ mx: typeof mx; identity: string; body: typeof content }>(undefined);
  const before = committed.current;
  // A preview does not say that a job changed. As soon as hydration settles, its body wins and
  // the disclosure's job key decides whether it remains open.
  const retained =
    terminalPreview &&
    before &&
    before.mx === mx &&
    before.identity === identity &&
    hasOpenJobInspection(bodyRef.current)
      ? before.body
      : undefined;
  useLayoutEffect(() => {
    committed.current = identity ? { mx, identity, body: retained ?? content } : undefined;
  }, [mx, identity, retained, content]);
  return useMemo(() => {
    if (!retained || !terminalPreview) return content;
    // Keep the rendered work in place, but take the reply phase from the terminal edit.
    return {
      ...retained,
      [STREAM_STATUS_KEY]: terminalPreview[STREAM_STATUS_KEY],
      [STREAM_STATUS_TS_KEY]: terminalPreview[STREAM_STATUS_TS_KEY],
      [AI_RUN_METADATA_KEY]: terminalPreview[AI_RUN_METADATA_KEY],
      'm.new_content': terminalPreview['m.new_content'],
    };
  }, [content, retained, terminalPreview]);
}
