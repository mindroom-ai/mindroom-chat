import { isRecord } from '../lib/isRecord';
import type { AiRunModelInfo } from '../matrix/protocol/aiRun';
import type { ToolTraceEvent } from '../matrix/protocol/toolTrace';

export type SubagentJobHint = {
  title?: string;
  previousModel?: AiRunModelInfo;
  requestedModel?: string;
};

/** Native background receipts name the exact session. Neither result prose nor task text is metadata. */
export const readSubagentReceipt = (event: ToolTraceEvent) => {
  const { result_preview: result, args_preview: args } = event;
  if (event.type !== 'tool_call_completed' || event.tool_name !== 'run_subagent' || event.is_error)
    return undefined;
  if (typeof result !== 'string' || typeof args !== 'string') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(result);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || typeof parsed.subagent_id !== 'string') return undefined;
  // `task` is required. Its sole visible boundary only anchors the prefix if the preview
  // is intact. Before it, only bounded scalar arguments can be followed by other fields:
  // a title followed by key-like text could instead be one unescaped title.
  if (event.truncated || /…|\*\*\*redacted\*\*\*|redaction failed/i.test(args)) return undefined;
  const [head, task, ambiguous] = args.split(', task=', 3);
  if (!head || task === undefined || ambiguous !== undefined) return undefined;
  const hint: SubagentJobHint = {};
  const fields = head.split(/, (?=[A-Za-z_][\w.-]*=)/);
  for (const [index, field] of fields.entries()) {
    if (/^(?:agent_name=\w+|minimal=(?:true|false))$/.test(field)) continue;
    const model = /^model=([\w./:@+-]+)$/.exec(field)?.[1];
    if (model && !hint.requestedModel) {
      if (model !== 'null') hint.requestedModel = model;
    } else if (index === fields.length - 1 && field.startsWith('title=')) {
      const title = field.slice('title='.length).trim();
      if (title && title !== 'null' && !/[\r\n]/.test(title)) hint.title = title;
    } else {
      return undefined;
    }
  }
  return { session: parsed.subagent_id, hint };
};
