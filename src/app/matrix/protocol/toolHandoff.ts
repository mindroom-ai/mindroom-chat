import type { ToolTraceEvent } from './toolTrace';

/** A handoff is not a result and cannot be inferred from a receipt or a started call. */
export const isToolHandoff = (event: ToolTraceEvent | undefined): boolean => {
  const id = event?.background_job_id;
  return (
    event?.type === 'tool_call_completed' &&
    typeof id === 'string' &&
    (id.length === 16 || id.length === 64) &&
    !/[^0-9a-f]/.test(id)
  );
};
