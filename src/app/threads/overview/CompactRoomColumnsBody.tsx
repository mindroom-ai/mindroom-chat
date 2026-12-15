import { type ComponentPropsWithoutRef, useLayoutEffect, useRef } from 'react';
import { Box } from 'folds';
import { usePassivePeek } from '../../lib/hooks/usePaneCollapsed';
import type { ThreadRecord } from '../../event-store/threads/types';
import type { CompactTimeBandId } from './compactTimeBands';
import type { CompactListBodyProps } from './CompactRoomVerticalBody';
import * as css from './CompactRoomView.css';
import { isCompactFocusRequestOpen, meetCompactFocusRequest } from './compactFocusRequest';
import { PinFailedAlert } from './CompactThreadCardChrome';
import { CompactThreadColumns, getCompactColumnSignal } from './CompactThreadColumns';
import type { CompactThreadSection, CompactThreadSectionId } from './compactThreadSections';
import { useCompactColumnsBoard } from './useCompactColumnsBoard';

export type CompactRoomColumnsBodyProps = CompactListBodyProps & {
  bandBeforeId?: ReadonlyMap<string, CompactTimeBandId>;
  sections: readonly CompactThreadSection[];
  sectionOrder?: readonly CompactThreadSectionId[];
  getRecord: (id: string) => ThreadRecord | undefined;
  menuProtectedId?: string;
  boardProps?: Omit<ComponentPropsWithoutRef<'div'>, 'children'>;
  onReorder: (order: CompactThreadSectionId[]) => void;
};

/**
 * Columns-mode body. Mounted exclusively while Columns mode is active so
 * the vertical virtualizer (`useVirtualCompactList`) never runs against the multi-column DOM.
 */
export function CompactRoomColumnsBody({
  variant,
  scopeKey,
  cards,
  sections,
  folded,
  sectionOrder,
  sectionCounts,
  countPending,
  emptyNeedsYouLabel,
  bucketMotion,
  bandBeforeId,
  getRecord,
  getRowId,
  memory,
  focusRequest,
  pinError,
  notice,
  boardProps,
  menuProtectedId,
  fixedDone,
  quietStaleAction,
  onToggleFold,
  onViewport,
  restoreCardFocus,
  onReorder,
}: CompactRoomColumnsBodyProps) {
  const passive = usePassivePeek();
  const viewRef = useRef<HTMLDivElement>(null);
  const board = useCompactColumnsBoard({
    viewRef,
    scopeKey,
    sections,
    folded,
    scrollMemory: memory,
    getRowId,
    onViewport: passive ? undefined : onViewport,
  });

  // Honor both initial mount `?focusEvent=1` links (including fresh-tab `entryKey: "default"`)
  // and subsequent pushed links while avoiding overrides when returning to saved column scroll.
  const requestKey = focusRequest && `${focusRequest.entryKey ?? ''} ${focusRequest.eventId}`;
  const mountRequestKeyRef = useRef(requestKey);
  const mountRequestHandledRef = useRef(false);
  const isMountRequest = !!focusRequest && requestKey === mountRequestKeyRef.current;
  const isDefaultEntry = !focusRequest?.entryKey || focusRequest.entryKey === 'default';
  const focusRequestActive =
    !!focusRequest &&
    (isMountRequest
      ? !mountRequestHandledRef.current &&
        !(focusRequest.returned && board.hadSavedColumnsOnMount) &&
        (isDefaultEntry || isCompactFocusRequestOpen(memory, focusRequest))
      : !!focusRequest.pushed && isCompactFocusRequestOpen(memory, focusRequest));
  const focusSection = focusRequestActive
    ? sections.find(
        ({ id, rootIds }) => !folded.includes(id) && rootIds.includes(focusRequest.eventId)
      )?.id
    : undefined;

  const { placeCard } = board;
  useLayoutEffect(() => {
    if (requestKey !== mountRequestKeyRef.current) mountRequestKeyRef.current = undefined;
    if (!focusRequest || !focusSection) return undefined;
    return placeCard(focusRequest.eventId, (card) => {
      card.scrollIntoView?.({ block: 'nearest' });
      if (isMountRequest) mountRequestHandledRef.current = true;
      meetCompactFocusRequest(memory, focusRequest);
    });
  }, [focusRequest, isMountRequest, memory, focusSection, requestKey, placeCard]);

  useLayoutEffect(() => {
    // A fully folded board has no column window to report layout.
    if (board.allOpenIds.length === 0 && viewRef.current) restoreCardFocus?.(viewRef.current);
  }, [board.allOpenIds.length, restoreCardFocus]);

  return (
    <Box
      ref={viewRef}
      className={variant === 'room' ? css.ViewColumns : css.ViewColumnsPage}
      data-compact-room-view={variant === 'room' ? 'true' : undefined}
      data-space-threads-list={variant === 'page' ? 'true' : undefined}
      data-compact-card-count={board.allOpenIds.length}
      tabIndex={-1}
    >
      {board.focusSnapshot}
      {pinError && <PinFailedAlert />}
      {notice}
      <CompactThreadColumns
        {...boardProps}
        boardRef={board.boardRef}
        sections={sections}
        emptyNeedsYouLabel={emptyNeedsYouLabel}
        folded={folded}
        fullOrder={sectionOrder}
        scopeKey={scopeKey}
        placers={board.placers}
        positions={board.positions}
        onWindowLayout={
          restoreCardFocus
            ? () => {
                if (onViewport) board.onWindowLayout();
                // Column windows commit separately. Wait for the board's scroller and the
                // active layer to be attached before trying the just-mounted cards.
                queueMicrotask(() => {
                  if (viewRef.current) restoreCardFocus(viewRef.current);
                });
              }
            : onViewport
              ? board.onWindowLayout
              : undefined
        }
        menuProtectedId={menuProtectedId}
        bucketMotion={bucketMotion}
        countPending={countPending}
        bandBeforeId={bandBeforeId}
        getCount={(section) => sectionCounts.get(section.id) ?? 0}
        getSignal={(section) =>
          getCompactColumnSignal(section, (id, status) => getRecord(id)?.status[status])
        }
        fixedDone={fixedDone}
        quietStaleAction={quietStaleAction}
        onToggleFold={onToggleFold}
        onReorder={onReorder}
        renderCard={cards.renderCard}
        singleRoom={cards.singleRoom}
      />
    </Box>
  );
}
