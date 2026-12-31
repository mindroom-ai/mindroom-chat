export type ToolTraceEvent = {
  type?: unknown;
  tool_name?: unknown;
  args_preview?: unknown;
  result_preview?: unknown;
  truncated?: unknown;
  // The latest output a running call reported; only live frames carry it.
  progress?: unknown;
  // When the call started, in Unix seconds; carried on live and sub-agent frames (toolStartedAt).
  started_at?: unknown;
  // When a completed call settled, in Unix seconds; carried on sub-agent frames (toolEndedAt).
  ended_at?: unknown;
  // The provider's ID of the call, which a secret request names (secretRequest.ts `anchor`).
  tool_call_id?: unknown;
  // On completion, the shell job that took over observation of this nested call.
  background_job_id?: unknown;
  // True on a completed call that did not succeed (an error, refusal, denial, cancellation or
  // interruption; its result says which).
  is_error?: unknown;
};

export type ToolMetadataStatus = 'loading' | 'unavailable';

type ToolTraceContent = {
  version?: unknown;
  events?: unknown;
};

export const MINDROOM_TOOL_TRACE_KEY = 'io.mindroom.tool_trace';

const asToolTrace = (trace: unknown): ToolTraceContent | undefined =>
  trace && typeof trace === 'object' ? trace : undefined;

const getToolTraceEvents = (trace: ToolTraceContent | undefined): ToolTraceEvent[] | undefined => {
  const eventsRaw = trace?.events;
  if (!Array.isArray(eventsRaw) || eventsRaw.length === 0) return undefined;

  const events = eventsRaw.filter(
    (event): event is ToolTraceEvent => !!event && typeof event === 'object'
  );

  return events.length > 0 ? events : undefined;
};

export const isToolTraceV2 = (content: Record<string, unknown>): boolean =>
  asToolTrace(content[MINDROOM_TOOL_TRACE_KEY])?.version === 2;

export const getContentToolTraceEvents = (
  content: Record<string, unknown>
): ToolTraceEvent[] | undefined =>
  getToolTraceEvents(asToolTrace(content[MINDROOM_TOOL_TRACE_KEY]));

/** The events of a tool trace value (`content['io.mindroom.tool_trace']`) when it is version 2. */
export const getToolTraceV2Events = (trace: unknown): ToolTraceEvent[] | undefined => {
  const toolTrace = asToolTrace(trace);
  return toolTrace?.version === 2 ? getToolTraceEvents(toolTrace) : undefined;
};

/** A Unix-seconds timestamp on a trace event, or undefined when missing or not a finite number. */
const toolTimestamp = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/** When a tool call started, in Unix seconds; undefined when missing or malformed. */
export const toolStartedAt = (event: ToolTraceEvent | undefined): number | undefined =>
  toolTimestamp(event?.started_at);

/** When a tool call completed, in Unix seconds; undefined when missing or malformed. */
export const toolEndedAt = (event: ToolTraceEvent | undefined): number | undefined =>
  toolTimestamp(event?.ended_at);

/** A trace event's call ID; undefined when it carries none. */
export const toolTraceCallId = (event: ToolTraceEvent | undefined): string | undefined =>
  typeof event?.tool_call_id === 'string' && event.tool_call_id !== ''
    ? event.tool_call_id
    : undefined;

/** Pair legacy audit starts with their completions; v2 frames already represent separate executions. */
export const resolveAuditToolCalls = <T extends ToolTraceEvent>(
  content: Record<string, unknown>,
  frames: readonly T[]
): readonly (T | undefined)[] => {
  if (isToolTraceV2(content)) return frames;
  const calls: (T | undefined)[] = [...frames];
  const outstanding = new Map<string, number[]>();
  for (const [index, frame] of frames.entries()) {
    const name = frame.tool_name;
    const id = typeof name === 'string' && name ? toolTraceCallId(frame) : undefined;
    if (!id) continue;
    const key = JSON.stringify([id, name]);
    const starts = outstanding.get(key) ?? [];
    if (frame.type === 'tool_call_started') {
      starts.push(index);
      outstanding.set(key, starts);
    } else if (frame.type === 'tool_call_completed' || frame.type === undefined) {
      const start = starts.shift();
      if (start === undefined) continue;
      calls[index] = {
        ...calls[start],
        ...frame,
        type: frame.type,
        background_job_id: frame.background_job_id,
      };
      calls[start] = undefined;
      if (!starts.length) outstanding.delete(key);
    }
  }
  return calls;
};

/**
 * The tool calls a reply runs now: those its trace still shows as started. A stream that ended
 * without completing a call (it was stopped, or failed) runs none, so `streaming` false gives none.
 */
export const runningToolCalls = (
  events: readonly ToolTraceEvent[] | undefined,
  streaming: boolean
): { count: number; names: string[] } => {
  const running = streaming
    ? (events?.filter(({ type }) => type === 'tool_call_started') ?? [])
    : [];
  const names = running.flatMap(({ tool_name: name }) =>
    typeof name === 'string' && name ? [name] : []
  );
  return { count: running.length, names: [...new Set(names)] };
};
