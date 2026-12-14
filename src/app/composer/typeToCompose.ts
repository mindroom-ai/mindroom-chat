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
export const isPasteKey = (evt: KeyboardEvent): boolean =>
  (evt.ctrlKey || evt.metaKey) && !evt.altKey && shortcutLetter(evt) === 'v';
// A letter or digit without a modifier other than Shift.
export const isTypingKey = (evt: KeyboardEvent): boolean =>
  !evt.ctrlKey && !evt.metaKey && !evt.altKey && /^(Key[A-Z]|Digit\d)$/.test(evt.code ?? '');

/**
 * Shared by RoomView and AllThreadsComposer. Typing a letter or digit with nothing editable
 * focused starts a message, and Escape outside a field or menu returns to the composer. On
 * Cmd+V or Ctrl+V (with Shift too), moving focus during keydown lets the browser paste into it.
 * SecondThreadPanel uses the same key and focus guards within its own column.
 */
export const useTypeToCompose = (
  focusComposer: (evt: KeyboardEvent) => boolean,
  enabled: boolean
) => {
  const handleKey = useCallback(
    (evt: KeyboardEvent) => {
      if (!enabled || evt.defaultPrevented) return;
      if (!isTypingKey(evt) && !isPasteKey(evt)) return;
      // The agent's computer screen takes its own keystrokes.
      if (computerOwnsKeyboardEvent(evt) || editableActiveElement() || focusOwnsTyping()) return;
      focusComposer(evt);
    },
    [enabled, focusComposer]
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
