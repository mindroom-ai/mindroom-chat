import { sanitizeJsonValue } from './eventSourceDocuments';
import { exceedsTreeNodeLimit } from './jsonSourceTree';

const MAX_JSON_CHARS = 2_000_000;

export function readJson(text: string): { value: unknown } | 'tooLarge' | 'invalid' {
  if (text.length > MAX_JSON_CHARS) return 'tooLarge';
  try {
    const value: unknown = JSON.parse(text);
    // Validate depth before sanitizing, formatting, or traversing the parsed value.
    if (exceedsTreeNodeLimit(value)) return 'tooLarge';
    return { value: sanitizeJsonValue(value) };
  } catch {
    return 'invalid';
  }
}
