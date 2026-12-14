import { useCallback } from 'react';
import { computerOwnsKeyboardEvent } from '../computer/computerFocus';
import { editableActiveElement } from '../lib/dom';
import { useKeyDown } from '../lib/hooks/useKeyDown';
import { shortcutLetter } from '../lib/keyboard';
import { useShortcut } from '../shortcuts/useShortcut';

// Dialogs, menus and lists keep their own typing (fields, type-ahead), and so does a region
// marked `data-keeps-typing`.
const OWNS_TYPING_SELECTOR =
  '[role="dialog"], [role="menu"], [role="listbox"], [data-keeps-typing]';
export const focusOwnsTyping = (): boolean =>
  typeof document !== 'undefined' && !!document.activeElement?.closest?.(OWNS_TYPING_SELECTOR);

// Paste (Cmd+V, Ctrl+V), with Shift too for paste as plain text, but no Alt combination. The V is
// the layout's (Dvorak's sits on the physical period key), or the key's own on a non-Latin layout.
const isPasteKey = (evt: KeyboardEvent): boolean =>
  (evt.ctrlKey || evt.metaKey) && !evt.altKey && shortcutLetter(evt) === 'v';
// A letter or digit without a modifier other than Shift.
const isTypingKey = (evt: KeyboardEvent): boolean =>
  !evt.ctrlKey && !evt.metaKey && !evt.altKey && /^(Key[A-Z]|Digit\d)$/.test(evt.code ?? '');

export const startsMessage = (evt: KeyboardEvent): boolean =>
  (isTypingKey(evt) || isPasteKey(evt)) &&
  !computerOwnsKeyboardEvent(evt) &&
  !editableActiveElement() &&
  !focusOwnsTyping();

/**
 * Shared by RoomView and AllThreadsComposer. Typing a letter or digit with nothing editable
 * focused starts a message, and Escape outside a field or menu returns to the composer. On
 * Cmd+V or Ctrl+V (with Shift too), moving focus during keydown lets the browser paste into it.
 */
export const useTypeToCompose = (
  focusComposer: (evt: KeyboardEvent) => boolean,
  enabled: boolean
) => {
  const handleKey = useCallback(
    (evt: KeyboardEvent) => {
      if (evt.defaultPrevented || !startsMessage(evt)) return;
      focusComposer(evt);
    },
    [focusComposer]
  );
  useKeyDown(enabled && typeof window !== 'undefined' ? window : null, handleKey);
  useShortcut(
    'focusComposer',
    (evt) => {
      if (!enabled || focusOwnsTyping()) return false;
      return focusComposer(evt);
    },
    enabled
  );
};
