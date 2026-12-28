import { isRecord } from '../lib/isRecord';
import type { AiRunModelInfo } from '../matrix/protocol/aiRun';
import { isToolHandoff } from '../matrix/protocol/toolHandoff';
import type { ToolTraceEvent } from '../matrix/protocol/toolTrace';

export type SubagentJobHint = {
  title?: string;
  previousModel?: AiRunModelInfo;
  requestedModel?: string;
};

/** Native background receipts name the exact session. Neither result prose nor task text is metadata. */
export const readSubagentReceipt = (event: ToolTraceEvent) => {
  const { result_preview: result, args_preview: args } = event;
  if (
    event.type !== 'tool_call_completed' ||
    event.tool_name !== 'run_subagent' ||
    event.is_error ||
    isToolHandoff(event)
  )
    return undefined;
  if (typeof result !== 'string' || typeof args !== 'string') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(result);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || typeof parsed.subagent_id !== 'string') return undefined;
  // The preview is unescaped. Only scalars at the start have trustworthy boundaries.
  // A title is display-only. Stop after it without interpreting any later fields.
  const hint: SubagentJobHint = {};
  for (let start = 0; start < args.length;) {
    const end = args.indexOf(', ', start);
    if (end < 0 && event.truncated) break;
    const field = args.slice(start, end < 0 ? undefined : end);
    if (/…|\*\*\*redacted\*\*\*|redaction failed|[\r\n]/i.test(field)) break;
    if (field.startsWith('title=')) {
      const title = field.slice('title='.length).trim();
      // A comma followed by prose is not a field boundary.
      if (title && title !== 'null' && (end < 0 || /^[a-z_]\w*=/i.test(args.slice(end + 2))))
        hint.title = title;
      break;
    }
    const model = /^model=([\w./:@+-]+)$/.exec(field)?.[1];
    if (model) {
      if (model !== 'null') hint.requestedModel = model;
    } else if (
      !/^(?:agent_name=[\w.-]+|minimal=(?:true|false)|background_after=(?:null|-?\d+(?:\.\d+)?))$/.test(
        field
      )
    ) {
      break;
    }
    if (end < 0) break;
    start = end + 2;
  }
  return hint.title || hint.requestedModel ? { session: parsed.subagent_id, hint } : undefined;
};
