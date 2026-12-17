import { revealDirectionControls } from '../../ui/directional';

const MAX_CELL_DISPLAY_CHARS = 4_096;

export function displayCellText(value: string): string {
  const clipped = value.length > MAX_CELL_DISPLAY_CHARS;
  const preview = clipped
    ? value.slice(0, MAX_CELL_DISPLAY_CHARS).replace(/[\uD800-\uDBFF]$/u, '')
    : value;
  const singleLine = revealDirectionControls(preview).replace(/\r\n|[\r\n\u2028\u2029]/g, ' ↵ ');
  return clipped ? `${singleLine}…` : singleLine;
}
