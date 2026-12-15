import { toToolArgumentFields } from '../approvals/argumentFields';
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
  // The preview is not escaped. Everything from the first task argument on could be its prose.
  const [head, task] = args.split(/(?:^|, )task=/, 2);
  const fields = toToolArgumentFields(task === undefined ? '' : head);
  const hint: SubagentJobHint = {};
  const seen = new Set<string>();
  if ('fields' in fields)
    for (const { key, value } of fields.fields) {
      if (key !== 'model' && key !== 'title') continue;
      if (seen.has(key)) return undefined;
      seen.add(key);
      if (value.kind !== 'text') continue;
      const text = value.text.trim();
      if (!text || /redact(?:ed|ion failed)|…|[\r\n]/i.test(text) || text === 'null') continue;
      if (key === 'title') hint.title = text;
      else if (/^[\w./:@+-]+$/.test(text)) hint.requestedModel = text;
    }
  return { session: parsed.subagent_id, hint };
};
