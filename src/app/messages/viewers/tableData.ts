export const MAX_TABLE_ROWS = 50_000;
export const MAX_TABLE_COLUMNS = 200;
export const MAX_TABLE_CELLS = 500_000;
export const MAX_TABLE_TEXT_CHARS = 5_000_000;

export type TableData = {
  headers: readonly string[];
  rows: readonly (readonly string[])[];
  truncated?: boolean;
};

export function columnLetter(index: number): string {
  let result = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    result = String.fromCharCode(65 + ((n - 1) % 26)) + result;
  }
  return result;
}
