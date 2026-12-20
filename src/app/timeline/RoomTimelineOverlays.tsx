import { Chip } from '../ui/glass/GlassPrimitives';
import { floatingChipSurface } from '../ui/glass/Surface.css';
import {
  useLayoutEffect,
  useRef,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { Box, Icon, Icons, Spinner, Text, config, type IconSrc } from 'folds';
import { getEventElementById } from '../event-store/timeline/timelineScrollUtils';
import { isTextEditor } from '../lib/textEditor';
import * as css from './RoomTimeline.css';
import { overviewInsetStyle } from '../ui/FilterBarSlot';
import * as overlay from '../ui/styles/RoomOverlay.css';
import { ThreadStreamingDot } from '../threads/ThreadStreamingDot';
import type { ThreadReplyAboveStatus } from './useThreadReplyAbove';

/**
 * What the room timeline lays over and around its rows: the floating pills, a thread's loading
 * lines, and the boxes' insets.
 */

/**
 * The room timeline's rows begin below the floating header and, where it shows, the thread filter
 * bar: the overview inset is the bar's height with its margins. The inset joins the band the
 * header covers, so a row scrolled into it counts as out of sight. Without the bar (the Full
 * view) it is a gap twice the Compact cards' one, so that a short room overflows by more than a
 * small wheel turn and loads its older rows only when the reader reaches its top
 * (live/room-load-older-keeps-reader).
 */
const roomViewStyle: CSSProperties = {
  minHeight: 0,
  position: 'relative',
  ...overviewInsetStyle(config.space.S400),
};
export const roomViewStyleUnder = (barHeight: number | null): CSSProperties =>
  barHeight === null ? roomViewStyle : { ...roomViewStyle, ...overviewInsetStyle(barHeight) };
export const threadViewStyle: CSSProperties = { minHeight: 0, position: 'relative' };

/** A pagination sentinel at the top of the virtual list, where its first row is, taking no place. */
export const listTopSentinelStyle: CSSProperties = {
  position: 'absolute',
  insetBlockStart: 0,
  insetInline: 0,
  height: 1,
  pointerEvents: 'none',
};

/** As tall as the footer inset: a growing composer moves the newest row up with it. */
export const footerProbeStyle: CSSProperties = {
  position: 'absolute',
  insetInlineStart: 0,
  bottom: 0,
  width: 0,
  height: overlay.footerInset,
  visibility: 'hidden',
  pointerEvents: 'none',
};

/** A pill over the timeline that takes the reader somewhere or settles the unread state. */
export function FloatingAction({
  icon,
  label,
  onSelect,
  primary = false,
}: {
  icon: IconSrc;
  label: string;
  onSelect: () => void;
  primary?: boolean;
}) {
  const variant = primary ? 'Primary' : 'SurfaceVariant';
  return (
    <Chip
      className={classNames(css.FloatingAction, floatingChipSurface({ variant }))}
      onClick={onSelect}
      variant={variant}
      outlined
      radii="Pill"
      before={<Icon src={icon} size="50" />}
    >
      <Text size="L400" style={{ textWrap: 'balance' }}>
        {label}
      </Text>
    </Chip>
  );
}

/**
 * Jump to Latest, above the composer, while the reader is away from the rows' latest end; its
 * arrow points there: down, or `up` when the newest row is the first.
 */
export function JumpToLatestAction({
  onSelect,
  up = false,
  replyAbove,
  showLatest = true,
  mousePoint,
  scrollRef,
}: {
  onSelect: () => void;
  up?: boolean;
  replyAbove?: ReactNode;
  showLatest?: boolean;
  mousePoint?: RefObject<{ x: number; y: number } | null>;
  scrollRef?: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation();
  const label = t('mindroomUi.threads.mindroomRoomTimeline.jumpToLatest');
  const floatRef = useRef<HTMLDivElement>(null);
  const latestRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const float = floatRef.current;
    const latest = latestRef.current;
    const point = mousePoint?.current;
    if (!showLatest || !float || !latest || !point) return;
    const doc = float.ownerDocument;
    if (!doc.defaultView?.matchMedia('(hover: hover) and (pointer: fine)').matches) return;

    // Before the first paint, check the real hit stack, including the float's own hit area.
    const hits = doc.elementsFromPoint(point.x, point.y);
    const takesHit = (el: Element) => el === float || latest.contains(el);
    if (!hits[0] || !takesHit(hits[0])) return;
    const link = hits.find((el) => !takesHit(el))?.closest('a[href]');
    if (!link || !scrollRef?.current?.contains(link) || !link.matches(':hover')) return;

    float.dataset.deferJumpToLatest = '';
    const deferred = new AbortController();
    const reveal = () => {
      delete float.dataset.deferJumpToLatest;
      deferred.abort();
    };
    const checkPointer = (event: PointerEvent) => {
      if (
        event.pointerType !== 'mouse' ||
        !(event.target instanceof Node) ||
        !link.contains(event.target)
      ) {
        reveal();
        return;
      }
      // With Reply Above the wrapper is already transparent to pointer events.
      const footprint = float.classList.contains(css.ReplyAboveFloat) ? latest : float;
      const { left, right, top, bottom } = footprint.getBoundingClientRect();
      const { clientX: x, clientY: y } = event;
      if (x < left || x >= right || y < top || y >= bottom) reveal();
    };
    const options = { capture: true, signal: deferred.signal };
    doc.addEventListener('pointermove', checkPointer, options);
    doc.addEventListener('pointerover', checkPointer, options);
    link.addEventListener('pointerleave', reveal, { signal: deferred.signal });
    latest.addEventListener('focus', reveal, { signal: deferred.signal });
    return reveal;
  }, [mousePoint, scrollRef, showLatest]);

  return (
    <div
      ref={floatRef}
      data-timeline-overlay="latest"
      data-jump-to-latest={showLatest ? '' : undefined}
      className={classNames(
        css.TimelineFloat({ position: 'Bottom' }),
        replyAbove ? css.ReplyAboveFloat : css.JumpToLatestFloat
      )}
    >
      {replyAbove}
      {showLatest && (
        <Chip
          ref={latestRef}
          className={classNames(css.FloatingAction, css.JumpToLatestButton, floatingChipSurface())}
          onMouseDown={(event) => {
            // Like dragging the timeline, tapping its arrow leaves the keyboard open.
            const doc = event.currentTarget.ownerDocument;
            if (
              isTextEditor(doc.activeElement) &&
              doc.defaultView?.matchMedia('(pointer: coarse)').matches
            )
              event.preventDefault();
          }}
          onClick={onSelect}
          variant="SurfaceVariant"
          outlined
          radii="Pill"
          title={label}
          before={<Icon src={up ? Icons.ArrowTop : Icons.ArrowBottom} size="50" />}
        >
          <Text as="span" size="L400" className={css.JumpToLatestLabel}>
            {label}
          </Text>
        </Chip>
      )}
    </div>
  );
}

/** Transfer focus from the fallback after View lands, unless the reader moved focus again. */
export const focusReplyAboveTarget = (scroll: HTMLElement | null, replyId: string): void => {
  if (!scroll || scroll.ownerDocument.activeElement !== scroll) return;
  const reply = getEventElementById(scroll, replyId);
  if (!reply) return;
  if (!reply.hasAttribute('tabindex') && reply.tabIndex < 0) reply.tabIndex = -1;
  reply.focus({ preventScroll: true });
};

export function ReplyAboveAction({
  kind,
  agent,
  focusFallback,
  onView,
  onDismiss,
}: {
  kind: ThreadReplyAboveStatus;
  agent: string;
  focusFallback: HTMLElement | null;
  onView: () => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  const activate = (event: MouseEvent<HTMLButtonElement>, action: () => void) => {
    if (event.currentTarget === event.currentTarget.ownerDocument.activeElement) {
      focusFallback?.focus({ preventScroll: true });
    }
    action();
  };
  const active = kind === 'streaming';
  const label = t(`mindroomUi.threads.mindroomRoomTimeline.replyAbove.${kind}`, { agent });
  const variant = active ? 'SurfaceVariant' : 'Primary';
  return (
    <div className={css.ReplyAboveActions}>
      <Chip
        className={classNames(css.FloatingAction, floatingChipSurface({ variant }))}
        onClick={(event) => activate(event, onView)}
        aria-label={label}
        variant={variant}
        outlined={active}
        radii="Pill"
        before={
          active ? (
            <ThreadStreamingDot aria-hidden />
          ) : (
            <Icon src={kind === 'finished' ? Icons.Check : Icons.Warning} size="50" aria-hidden />
          )
        }
        after={<Icon src={Icons.ArrowTop} size="50" aria-hidden />}
      >
        <Text as="span" size="L400" style={{ overflowWrap: 'anywhere', textWrap: 'balance' }}>
          {label}
        </Text>
      </Chip>
      {!active && (
        <Chip
          className={classNames(css.FloatingAction, floatingChipSurface({ variant: 'Primary' }))}
          onClick={(event) => activate(event, onDismiss)}
          variant="Primary"
          radii="Pill"
          aria-label={t('mindroomUi.threads.mindroomRoomTimeline.replyAbove.dismiss')}
        >
          <Icon src={Icons.Cross} size="50" aria-hidden />
        </Chip>
      )}
    </div>
  );
}

/** The boundary before the oldest loaded reply. */
export function ThreadLoadOlderLine({
  paginatingBack,
  onLoadOlder,
}: {
  paginatingBack: boolean;
  onLoadOlder: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Box justifyContent="Center" style={{ padding: config.space.S200 }}>
      <Chip
        variant="SurfaceVariant"
        radii="Pill"
        outlined
        before={
          paginatingBack ? (
            <Spinner size="50" variant="Secondary" />
          ) : (
            <Icon size="50" src={Icons.ArrowTop} />
          )
        }
        disabled={paginatingBack}
        onClick={paginatingBack ? undefined : onLoadOlder}
      >
        <Text size="L400">
          {paginatingBack
            ? t('mindroomUi.threads.mindroomRoomTimeline.loading')
            : t('mindroomUi.threads.mindroomRoomTimeline.loadOlderMessages')}
        </Text>
      </Chip>
    </Box>
  );
}

/** What a thread shows before rows exist: a failure or an initial spinner. */
export function ThreadLoadingLines({
  loadError,
  loading,
}: {
  loadError: boolean;
  loading: boolean;
}) {
  const { t } = useTranslation();
  return (
    <>
      {loadError && (
        <Box justifyContent="Center" style={{ padding: config.space.S400 }}>
          <Text size="T300" priority="300">
            {t('mindroomUi.threads.mindroomRoomTimeline.failedToLoadThisThread')}
          </Text>
        </Box>
      )}
      {loading && (
        <Box justifyContent="Center" style={{ padding: config.space.S400 }}>
          <Spinner size="300" variant="Secondary" />
        </Box>
      )}
    </>
  );
}
