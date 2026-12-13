/** Catalogs can use their customary comma or a semicolon to separate search terms. */
export const splitLocalizedKeywords = (keywords: string): string[] =>
  keywords
    .split(/[,،、，;；]/u)
    .map((keyword) => keyword.trim())
    .filter(Boolean);
