import { useEffect } from 'react';
import type { Atom, WritableAtom } from 'jotai';
import { atom, useAtom, useAtomValue, useSetAtom, useStore } from 'jotai';
import {
  atomWithLocalStorage,
  getLocalStorageItem,
  setLocalStorageItem,
} from '../../lib/state/atomWithLocalStorage';
import { createUserScopedAtomRegistry } from '../../lib/state/userScopedAtomRegistry';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { phoneNavDrawerOpenAtom } from '../../navigation/phoneNavDrawer';
import {
  BAR_HEIGHT,
  DEFAULT_HEIGHT,
  MIN_HEIGHT,
  clampToViewport,
  fitToViewport,
  isBar,
  type ViewportSize,
  type WindowRect,
} from './callWindowGeometry';
import { DEFAULT_TRANSCRIPT_SPLIT, clampSplit, isTranscriptSplit } from './transcriptLayout';

export type CallWindowMode = 'floating' | 'docked';
export type CallWindowSettings = {
  mode: CallWindowMode;
  rect?: WindowRect;
  /**
   * The viewport `rect` was placed in. The window fits `rect` from it to the viewport it shows in,
   * also after a reload or Dock and Float, and an expand from outside the window grows the bar
   * from there; a rectangle stored without it counts as placed in the viewport that reads it.
   */
  placedIn?: ViewportSize;
  expandedHeight?: number;
  /** The live transcript shows inside the window (in calls MindRoom transcribes). */
  transcript?: boolean;
  /** The stage's share of the window body beside the transcript, 0.25 to 0.8. */
  transcriptSplit?: number;
};

const DEFAULT_SETTINGS: CallWindowSettings = { mode: 'floating' };

export const callWindowStorageKey = (userId: string): string => `mindroom.callWindow:${userId}`;

const isPositive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

const normalizeRect = (value: unknown): WindowRect | undefined => {
  if (typeof value !== 'object' || value === null) return undefined;
  const { x, y, width, height } = value as Record<string, unknown>;
  // A position may be zero or negative while a window is dragged past an edge, so only its size must be positive.
  if (typeof x !== 'number' || !Number.isFinite(x)) return undefined;
  if (typeof y !== 'number' || !Number.isFinite(y)) return undefined;
  if (!isPositive(width) || !isPositive(height)) return undefined;
  return { x, y, width, height };
};

const normalizeViewport = (value: unknown): ViewportSize | undefined => {
  if (typeof value !== 'object' || value === null) return undefined;
  const { width, height } = value as Record<string, unknown>;
  return isPositive(width) && isPositive(height) ? { width, height } : undefined;
};

/** Anything malformed gives the defaults; a bad rectangle or height is dropped on its own. */
export const normalizeCallWindowSettings = (value: unknown): CallWindowSettings => {
  if (typeof value !== 'object' || value === null) return { ...DEFAULT_SETTINGS };
  const stored = value as Record<string, unknown>;
  if (stored.mode !== 'floating' && stored.mode !== 'docked') return { ...DEFAULT_SETTINGS };
  const settings: CallWindowSettings = { mode: stored.mode };
  const rect = normalizeRect(stored.rect);
  if (rect) settings.rect = rect;
  const placedIn = rect && normalizeViewport(stored.placedIn);
  if (placedIn) settings.placedIn = placedIn;
  const height = stored.expandedHeight;
  if (typeof height === 'number' && Number.isFinite(height) && height >= MIN_HEIGHT) {
    settings.expandedHeight = height;
  }
  if (typeof stored.transcript === 'boolean') settings.transcript = stored.transcript;
  if (isTranscriptSplit(stored.transcriptSplit)) settings.transcriptSplit = stored.transcriptSplit;
  return settings;
};

type CallWindowSettingsAtom = WritableAtom<CallWindowSettings, [CallWindowSettings], void>;

const createSettingsAtom = (userId: string): CallWindowSettingsAtom =>
  atomWithLocalStorage<CallWindowSettings>(
    callWindowStorageKey(userId),
    (key) => normalizeCallWindowSettings(getLocalStorageItem<unknown>(key, undefined)),
    (key, value) => {
      setLocalStorageItem(key, value);
    }
  );

const registry = createUserScopedAtomRegistry<CallWindowSettingsAtom>({
  create: createSettingsAtom,
  getStorageKey: callWindowStorageKey,
});

/** The account's call window settings, kept in localStorage; one atom per account. */
export const getCallWindowSettingsAtom = registry.getOrCreate;

/** Forgets the account's window settings, in memory and in localStorage (sign-out, account removal). */
export const clearCallWindowStore = (userId: string): void => {
  registry.clear(userId);
};

export const useCallWindowSettings = (): readonly [
  CallWindowSettings,
  (next: CallWindowSettings) => void,
] => {
  const userId = useMatrixClient().getSafeUserId();
  return useAtom(getCallWindowSettingsAtom(userId));
};

/**
 * Views of one account's settings for readers that do not place the window: they render again
 * when what they read changes, not on every move or resize. `expand` turns a stored bar back into
 * the window and answers whether there was a bar.
 */
type SettingsViews = {
  mode: WritableAtom<CallWindowMode, [CallWindowMode], void>;
  minimized: Atom<boolean>;
  expand: WritableAtom<null, [], boolean>;
  transcript: WritableAtom<boolean, [boolean], void>;
  split: WritableAtom<number, [number], void>;
};

const readViewport = () => ({ width: window.innerWidth, height: window.innerHeight });

const views = new WeakMap<CallWindowSettingsAtom, SettingsViews>();

const viewsOf = (settingsAtom: CallWindowSettingsAtom): SettingsViews => {
  const known = views.get(settingsAtom);
  if (known) return known;
  const made: SettingsViews = {
    mode: atom(
      (get) => get(settingsAtom).mode,
      (get, set, mode: CallWindowMode) => set(settingsAtom, { ...get(settingsAtom), mode })
    ),
    minimized: atom((get) => {
      const { mode, rect } = get(settingsAtom);
      return mode === 'floating' && !!rect && isBar(rect);
    }),
    expand: atom(null, (get, set) => {
      const settings = get(settingsAtom);
      const viewport = readViewport();
      const bar = shownRect(settings, viewport);
      if (!bar || !isBar(bar)) return false;
      set(settingsAtom, expandedSettings(settings, bar, viewport));
      return true;
    }),
    // The bar shows no transcript, so showing it gives a minimized window its height back.
    transcript: atom(
      (get) => get(settingsAtom).transcript === true,
      (get, set, shown: boolean) => {
        const settings = { ...get(settingsAtom), transcript: shown };
        const viewport = readViewport();
        const rect = shownRect(settings, viewport);
        const bar = shown && rect && isBar(rect) ? rect : undefined;
        set(settingsAtom, bar ? expandedSettings(settings, bar, viewport) : settings);
      }
    ),
    split: atom(
      (get) => get(settingsAtom).transcriptSplit ?? DEFAULT_TRANSCRIPT_SPLIT,
      (get, set, split: number) =>
        set(settingsAtom, { ...get(settingsAtom), transcriptSplit: clampSplit(split) })
    ),
  };
  views.set(settingsAtom, made);
  return made;
};

const useSettingsViews = (): SettingsViews =>
  viewsOf(getCallWindowSettingsAtom(useMatrixClient().getSafeUserId()));

/** Where the account's call view shows on desktop, and a way to change it. */
export const useCallWindowMode = () => useAtom(useSettingsViews().mode);

/**
 * Whether the call view floats in its window here: on desktop (every screen but a phone's) while
 * the account has not docked it. Otherwise it shows in its room's side panel.
 */
export const useCallViewFloats = (): boolean => {
  const desktop = useScreenSizeContext() !== ScreenSize.Mobile;
  const [mode] = useCallWindowMode();
  return desktop && mode === 'floating';
};

/**
 * Dock and Float move the call view to the other place, where it mounts anew, and the rail's call
 * button opens the floating window or brings it out of its bar: the focus their button had goes
 * to the title bar there (`to`) rather than to the page or staying on the rail. The call row's
 * Transcript hands its focus to the live transcript it opens in the window (`transcript`). `from`
 * is that button, which may stay a moment while the docked panel it was in moves out.
 */
export type FocusHandOff = { from: Element | null } & (
  { to: 'window' | 'transcript' } | { to: 'panel'; roomId: string }
);
export const focusHandOffAtom = atom<FocusHandOff | undefined>(undefined);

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

/**
 * Takes the focus handed to `to` (nothing while undefined) with `focus`, once: when the place
 * mounts, or at once when it shows already; unless something else took the focus meanwhile.
 */
export const useFocusHandOff = (
  to: FocusHandOff['to'] | undefined,
  focus: () => void,
  roomId?: string
): void => {
  const [handOff, setHandOff] = useAtom(focusHandOffAtom);
  const store = useStore();
  const latestFocus = useLatestRef(focus);
  useEffect(() => {
    if (!handOff || handOff.to !== to || (handOff.to === 'panel' && handOff.roomId !== roomId))
      return;
    // An effect before this one (a composer taking the focus) changed it; the next render has that.
    if (store.get(focusHandOffAtom) !== handOff) return;
    setHandOff(undefined);
    const focused = document.activeElement;
    if (focused && focused !== document.body && focused !== handOff.from) return;
    latestFocus.current();
  }, [handOff, latestFocus, roomId, setHandOff, store, to]);
};

/** Whether the account's floating window is minimized to its bar. */
export const useCallWindowMinimized = (): boolean => useAtomValue(useSettingsViews().minimized);

/** Gives a window minimized to its bar its height back; answers whether it was a bar. */
export const useExpandCallWindow = (): (() => boolean) => useSetAtom(useSettingsViews().expand);

/**
 * Whether the account's floating window shows the live transcript; set true, it also expands a
 * window minimized to its bar.
 */
export const getCallWindowTranscriptAtom = (userId: string) =>
  viewsOf(getCallWindowSettingsAtom(userId)).transcript;

/** The stage's share of the window body beside the live transcript (60 percent until moved). */
export const getCallWindowSplitAtom = (userId: string) =>
  viewsOf(getCallWindowSettingsAtom(userId)).split;

/**
 * Where the stored rectangle shows in `viewport`, in the window and for an expand from outside
 * it: fitted from the viewport it was placed in, so it keeps its distance to the nearer edges.
 */
export const shownRect = (
  settings: CallWindowSettings,
  viewport: ViewportSize
): WindowRect | undefined =>
  settings.rect && fitToViewport(settings.rect, settings.placedIn ?? viewport, viewport);

/**
 * The bar keeps the bottom edge of the window as it shows (`rect`, in `viewport`), and the old
 * height is remembered for the way back.
 */
export const minimizedSettings = (
  settings: CallWindowSettings,
  rect: WindowRect,
  viewport: ViewportSize
): CallWindowSettings => ({
  ...settings,
  rect: { ...rect, y: rect.y + rect.height - BAR_HEIGHT, height: BAR_HEIGHT },
  placedIn: viewport,
  expandedHeight: isBar(rect) ? settings.expandedHeight : rect.height,
});

/**
 * Grows upward from the bottom edge of the bar as it shows (`rect`, in `viewport`) to the
 * remembered height, then fits the viewport.
 */
export const expandedSettings = (
  settings: CallWindowSettings,
  rect: WindowRect,
  viewport: ViewportSize
): CallWindowSettings => {
  const height = settings.expandedHeight ?? DEFAULT_HEIGHT;
  const grown = { ...rect, y: rect.y + rect.height - height, height };
  return { ...settings, rect: clampToViewport(grown, viewport), placedIn: viewport };
};
