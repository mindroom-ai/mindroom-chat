import { isRecord } from '../../lib/isRecord';

export const EVENT_NONCE_KEY = 'io.mindroom.event_nonce';

const omitNonce = (content: Readonly<Record<string, unknown>>): Record<string, unknown> => {
  if (!Object.hasOwn(content, EVENT_NONCE_KEY)) return content;
  const result = { ...content };
  delete result[EVENT_NONCE_KEY];
  return result;
};

/** The raw nonce stays in the SDK's private decrypted content, not in message projections. */
export const withoutEventNonce = (content: Readonly<Record<string, unknown>>) => {
  const outer = omitNonce(content);
  const inner = outer['m.new_content'];
  if (!isRecord(inner)) return outer;
  const sanitized = omitNonce(inner);
  return sanitized === inner ? outer : { ...outer, 'm.new_content': sanitized };
};
