import { isRecord } from '../../lib/isRecord';
import { VISIBLE_BODY_KEY, WARMUP_SUFFIX_KEY } from './editMetadata';
import { formatToolBodyMarker, formatToolMarkerTail } from './toolPositions';
import { MINDROOM_TOOL_TRACE_KEY } from './toolTrace';

export { VISIBLE_BODY_KEY, WARMUP_SUFFIX_KEY };

export const MINDROOM_THINKING_PLACEHOLDER_BODY = 'Thinking...';
const TEAM_THINKING_PLACEHOLDER_BODY = '🤝 Team Response: Thinking...';

export const DEFAULT_MINDROOM_THINKING_PLACEHOLDER_MESSAGES = [
  'Making progress',
  'Almost there',
  'Boosting the GPUs',
  'Checking the thread',
  'Composing the reply',
];

export const getThinkingPlaceholderBody = (
  content: Record<string, unknown>
): string | undefined => {
  const newContent = isRecord(content['m.new_content']) ? content['m.new_content'] : undefined;
  const body = newContent?.body ?? content.body;
  return typeof body === 'string' ? body : undefined;
};

export const isThinkingPlaceholderBody = (content: Record<string, unknown>): boolean =>
  getThinkingPlaceholderBody(content) === MINDROOM_THINKING_PLACEHOLDER_BODY;

export const splitWarmupSuffix = (body: unknown, suffix: unknown) => {
  if (typeof body !== 'string' || typeof suffix !== 'string' || !suffix) return undefined;
  const separated = `\n\n${suffix}`;
  return body.endsWith(separated) ? { body: body.slice(0, -separated.length), suffix } : undefined;
};

/** A v2 body, sent directly or restored from v3, with markers but no answer text. */
const isToolMarkerOnlyBody = (body: string, trace: unknown): boolean => {
  if (!isRecord(trace) || trace.version !== 2 || !Array.isArray(trace.events)) return false;
  const markers = new Set<string>();
  const events: unknown[] = trace.events;
  for (const [index, event] of events.entries()) {
    if (!isRecord(event)) return false;
    const { tool_name: name, type } = event;
    if (
      typeof name !== 'string' ||
      !name ||
      (type !== 'tool_call_started' && type !== 'tool_call_completed')
    )
      return false;
    markers.add(formatToolBodyMarker(name, formatToolMarkerTail(index, type)));
  }
  const lines = body.split('\n').filter(Boolean);
  return lines.length > 0 && lines.every((line) => markers.delete(line));
};

/** The normal, team and tool-only placeholders in a trusted agent's durable progress edit. */
export const isProgressPlaceholderBody = (content: Record<string, unknown>): boolean => {
  const nested = content['m.new_content'];
  const source = isRecord(nested) ? nested : content;
  const canonical = source[VISIBLE_BODY_KEY] ?? content[VISIBLE_BODY_KEY];
  const body = getThinkingPlaceholderBody(content);
  const visible =
    typeof canonical === 'string' && canonical
      ? canonical
      : (splitWarmupSuffix(body, source[WARMUP_SUFFIX_KEY] ?? content[WARMUP_SUFFIX_KEY])?.body ??
        body);
  return (
    visible === MINDROOM_THINKING_PLACEHOLDER_BODY ||
    visible === TEAM_THINKING_PLACEHOLDER_BODY ||
    (typeof visible === 'string' &&
      isToolMarkerOnlyBody(
        visible,
        source[MINDROOM_TOOL_TRACE_KEY] ?? content[MINDROOM_TOOL_TRACE_KEY]
      ))
  );
};

export const resolveThinkingPlaceholderMessages = (
  configuredMessages: unknown
): readonly string[] => {
  if (!Array.isArray(configuredMessages)) return DEFAULT_MINDROOM_THINKING_PLACEHOLDER_MESSAGES;

  const messages = configuredMessages
    .filter((message): message is string => typeof message === 'string')
    .map((message) => message.trim())
    .filter((message) => message.length > 0);

  return messages.length > 0 ? messages : DEFAULT_MINDROOM_THINKING_PLACEHOLDER_MESSAGES;
};
