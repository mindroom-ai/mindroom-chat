import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAtomValue, useStore } from 'jotai';
import { Button, Icon, IconButton, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { ShortcutKeys, shortcutAttributes } from '../../shortcuts/ShortcutKeys';
import { useShortcut } from '../../shortcuts/useShortcut';
import { revealDirectionControls } from '../../ui/directional';
import { Surface } from '../../ui/glass/GlassPrimitives';
import {
  NOTICE_LEAVE_MS,
  bottomNoticeSlotAtom,
  composerNoticeSlotAtom,
  coverNoticeSlotAtom,
  pageNoticeSlotAtom,
} from '../../ui/noticeSlots';
import { threadResolveUndoStackAtom } from './threadResolveUndo';
import { undoThreadResolve } from './useMutateThreadTags';
import * as css from './ThreadResolveUndoNotice.css';

const DISMISS_MS = 6_000;

export function ThreadResolveUndoNotice() {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const store = useStore();
  const stack = useAtomValue(threadResolveUndoStackAtom);
  const coverSlot = useAtomValue(coverNoticeSlotAtom);
  const composerSlot = useAtomValue(composerNoticeSlotAtom);
  const bottomSlot = useAtomValue(bottomNoticeSlotAtom);
  const pageSlot = useAtomValue(pageNoticeSlotAtom);
  const slot = coverSlot ?? composerSlot ?? bottomSlot ?? pageSlot;
  const hasUndoEntries = stack.length > 0;

  // Keep the last contents for the exit, and restart the track for every live stack change.
  const [display, setDisplay] = useState({ stack, revision: 0 });
  if (hasUndoEntries && stack !== display.stack) {
    setDisplay({ stack, revision: display.revision + 1 });
  }
  const entry = display.stack.at(-1);
  const leaving = !hasUndoEntries && !!entry;
  useEffect(() => {
    if (!leaving) return undefined;
    const timer = window.setTimeout(() => setDisplay({ stack: [], revision: 0 }), NOTICE_LEAVE_MS);
    return () => window.clearTimeout(timer);
  }, [leaving]);

  const [interaction, setInteraction] = useState({ slot, hovered: false, focused: false });
  const paused = interaction.hovered || interaction.focused;
  if (interaction.slot !== slot || (!hasUndoEntries && paused)) {
    setInteraction({ slot, hovered: false, focused: false });
  }

  const dismiss = useCallback(() => {
    store.set(threadResolveUndoStackAtom, (current) => (current === stack ? [] : current));
  }, [stack, store]);
  const undo = () => {
    const current = store.get(threadResolveUndoStackAtom);
    const latest = current.at(-1);
    if (!latest) return false;
    store.set(threadResolveUndoStackAtom, current.slice(0, -1));
    undoThreadResolve(mx, latest).catch((error: unknown) => {
      // eslint-disable-next-line no-console
      console.error('[ThreadResolveUndoNotice] Undo failed:', error);
    });
    return true;
  };
  useShortcut('undoResolve', undo, hasUndoEntries);

  const trackRef = useRef<HTMLDivElement>(null);
  const countdown = useRef({ stack, remaining: DISMISS_MS });
  useLayoutEffect(() => {
    if (countdown.current.stack !== stack) countdown.current = { stack, remaining: DISMISS_MS };
    const time = countdown.current;
    const track = trackRef.current;
    // Moving to a different slot remounts the track, not the countdown.
    if (track && !track.style.animationDelay) {
      track.style.animationDelay = `${time.remaining - DISMISS_MS}ms`;
    }
    if (!stack.length || paused) return undefined;
    const start = performance.now();
    const timer = window.setTimeout(dismiss, time.remaining);
    return () => {
      window.clearTimeout(timer);
      time.remaining = Math.max(0, time.remaining - (performance.now() - start));
    };
  }, [dismiss, paused, slot, stack]);

  if (!entry || !slot) return null;
  const title = entry.title ? revealDirectionControls(entry.title) : undefined;
  const earlier = display.stack.length - 1;
  // Dialogs block global shortcuts; the phone drawer and members sheet do not.
  const shortcut = slot.hasAttribute('data-dialog-notice-slot') ? undefined : 'undoResolve';
  return createPortal(
    <Surface
      className={css.Card}
      data-cover-notice=""
      data-thread-resolve-undo="true"
      data-leaving={leaving || undefined}
      inert={leaving}
      onPointerEnter={(event) => {
        if (event.pointerType !== 'touch') setInteraction((state) => ({ ...state, hovered: true }));
      }}
      onPointerLeave={() => setInteraction((state) => ({ ...state, hovered: false }))}
      onFocus={({ target }) => {
        const focused = target.matches(':focus-visible');
        setInteraction((state) => ({ ...state, focused }));
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setInteraction((state) => ({ ...state, focused: false }));
        }
      }}
    >
      {!leaving && (
        <div
          key={display.revision}
          ref={trackRef}
          className={css.CountdownTrack}
          style={{
            animationDuration: `${DISMISS_MS}ms`,
            animationPlayState: paused ? 'paused' : 'running',
          }}
          aria-hidden="true"
        />
      )}
      <Icon size="200" src={Icons.Check} className={css.Check} aria-hidden="true" />
      <Text as="span" size="T300" truncate className={css.Message} title={title}>
        {title ? (
          <>
            {t('thread.resolved')}: <bdi>{title}</bdi>
          </>
        ) : (
          t('threadActions.resolveUndoNotice')
        )}
      </Text>
      {earlier > 0 && (
        <Text
          as="span"
          size="L400"
          priority="300"
          dir="ltr"
          className={css.CountBadge}
          title={t('threadNav.moreThreads', { count: earlier })}
        >
          +{earlier}
        </Text>
      )}
      <Button
        type="button"
        size="300"
        radii="Pill"
        fill="Soft"
        variant="Primary"
        className={css.Undo}
        {...shortcutAttributes(shortcut)}
        data-thread-resolve-undo-button="true"
        onClick={undo}
      >
        <Text as="span" size="B300">
          {t('sharedUi.imageTile.undo')}
        </Text>
        {shortcut && <ShortcutKeys id={shortcut} />}
      </Button>
      <IconButton
        type="button"
        size="300"
        radii="Pill"
        fill="None"
        className={css.Control}
        aria-label={t('mindroomUi.notices.dismiss')}
        onClick={dismiss}
      >
        <Icon size="100" src={Icons.Cross} aria-hidden="true" />
      </IconButton>
    </Surface>,
    slot
  );
}
