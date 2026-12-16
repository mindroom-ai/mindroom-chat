import type { TFunction } from 'i18next';

export const MEMBER_JOIN_KEY = 'sharedUi.memberEvents.joined';

/** Split the catalog's bold name slot before inserting literal text. */
export function memberJoinSentence(t: TFunction, handle: string) {
  const [before = '', bold = '', after = ''] = t(MEMBER_JOIN_KEY, {
    skipInterpolation: true,
  }).split(/<\/?b>/);
  // The row isolates the bold slot with <bdi>, without invisible characters in Find's text.
  const name = bold.replace(/[\u2068\u2069]/g, '').replace('{{userName}}', () => handle);
  return [before, name, after] as const;
}
