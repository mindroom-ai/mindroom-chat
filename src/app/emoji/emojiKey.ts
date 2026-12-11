/** Unicode clients differ in whether they include a text or emoji presentation selector. */
export const emojiPresentationKey = (unicode: string): string =>
  unicode.replace(/[\uFE0E\uFE0F]/g, '');
