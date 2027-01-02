import { fieldStateOf } from '../../shortcuts/shortcuts';

const DIALOG = 'dialog, [role="dialog"], [role="alertdialog"]';
const MODAL = ':is(dialog:modal, [aria-modal="true"], [data-modal-sheet])';
const TEXT_FIELDS =
  'input, textarea, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';

const dialogHasText = () =>
  [...document.querySelectorAll<HTMLElement>(TEXT_FIELDS)].some((field) => {
    if (!field.closest(DIALOG)?.matches(MODAL)) return false;
    if (field.matches(':disabled, [readonly], [aria-readonly="true"]')) return false;
    return (
      !field.closest('[hidden], [inert], [aria-hidden="true"], [aria-disabled="true"]') &&
      fieldStateOf(field) === 'text' &&
      field.getClientRects().length > 0 &&
      getComputedStyle(field).visibility === 'visible'
    );
  });

const checks = new Set<() => boolean>();

export const liveTabWouldLoseWork = () => [...checks].some((check) => check()) || dialogHasText();

export const watchLiveTabWork = (check: () => boolean) => {
  checks.add(check);
  return () => void checks.delete(check);
};
