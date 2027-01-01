import type { useStore } from 'jotai';
import { phoneNavDrawerOpenAtom } from '../../navigation/phoneNavDrawer';
import { focusHandOffAtom, type FocusHandOff } from './callWindowState';

const FOCUS_HAND_OFF_TIMEOUT_MS = 5_000;

/** Gives a docked panel focus across navigation, unless the person takes it elsewhere. */
export const queuePanelFocusHandOff = (
  store: ReturnType<typeof useStore>,
  doc: Document,
  roomId: string
) => {
  let pending: FocusHandOff = { to: 'panel', roomId, from: doc.activeElement };
  const cancel = () => {
    if (store.get(focusHandOffAtom) === pending) store.set(focusHandOffAtom, undefined);
  };
  const focusChanged = () => {
    const now = doc.activeElement;
    if (now === pending.from || now === doc.body) return;
    // The thread this opens beside the messages focuses its composer (ThreadView): no move of
    // the person's, whose key or pointer press has cancelled the hand-off by then.
    if (now?.matches('[data-editable-name="RoomInput"]')) {
      pending = { ...pending, from: now };
      store.set(focusHandOffAtom, pending);
    } else cancel();
  };
  const pressed = (event: Event) => {
    if (!(event instanceof KeyboardEvent && event.repeat)) cancel();
  };
  const timeout = doc.defaultView?.setTimeout(cancel, FOCUS_HAND_OFF_TIMEOUT_MS);
  doc.addEventListener('focusin', focusChanged);
  doc.addEventListener('keydown', pressed, true);
  doc.addEventListener('pointerdown', pressed, true);
  doc.defaultView?.addEventListener('popstate', cancel);
  const stopDrawer = store.sub(phoneNavDrawerOpenAtom, () => {
    if (store.get(phoneNavDrawerOpenAtom)) cancel();
  });
  store.set(focusHandOffAtom, pending);
  const stop = store.sub(focusHandOffAtom, () => {
    if (store.get(focusHandOffAtom) === pending) return;
    doc.defaultView?.clearTimeout(timeout);
    doc.removeEventListener('focusin', focusChanged);
    doc.removeEventListener('keydown', pressed, true);
    doc.removeEventListener('pointerdown', pressed, true);
    doc.defaultView?.removeEventListener('popstate', cancel);
    stopDrawer();
    stop();
  });
  // The phone menu can temporarily take focus while the panel is still mounting.
  return (target: HTMLElement | null | undefined) => {
    const current = doc.activeElement;
    if (
      !target ||
      store.get(focusHandOffAtom) !== pending ||
      (current !== pending.from && current !== doc.body)
    )
      return;
    pending = { ...pending, from: target };
    store.set(focusHandOffAtom, pending);
    target.focus({ preventScroll: true });
  };
};
