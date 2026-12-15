import { useLayoutEffect, useMemo, type ReactNode, type RefObject } from 'react';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import type { CompactThreadCardViewModel, ThreadRecord } from '../../event-store/threads/types';
import { useCompactThreadCardViewModels } from './compactThreadCardViewModel';

type GetRowId = (row: Element) => string | undefined;

export const rowIdToCardId = (getRowId?: GetRowId) =>
  getRowId &&
  ((card: HTMLElement) =>
    getRowId(card.closest('[data-scroll-anchor]') ?? card) ?? card.dataset.threadRootId);

export type CompactBodyCards = {
  singleRoom?: {
    room: Room;
    records: ReadonlyMap<string, ThreadRecord>;
    viewModelByRootRef: RefObject<Map<string, CompactThreadCardViewModel>>;
  };
  hasCard?: (id: string) => boolean;
  renderCard: (
    id: string,
    scrollRef: RefObject<HTMLDivElement | null>,
    model?: CompactThreadCardViewModel
  ) => ReactNode;
};

const EMPTY_RECORDS = new Map<string, ThreadRecord>();

export function useCompactBodyCards({
  visibleIds,
  singleRoom,
  hasCard,
  renderCard,
}: CompactBodyCards & { visibleIds: string[] }) {
  const models = useCompactThreadCardViewModels({
    room: singleRoom?.room,
    threadRootIds: visibleIds,
    threadRecordMap: singleRoom?.records ?? EMPTY_RECORDS,
  });
  const modelByRootId = useMemo(() => new Map(models.map((m) => [m.id.threadRootId, m])), [models]);
  const viewModelByRootRef = singleRoom?.viewModelByRootRef;
  useLayoutEffect(() => {
    const current = viewModelByRootRef?.current;
    if (!current) return undefined;
    // Each open column publishes only its own mounted models to the room's stable callbacks.
    modelByRootId.forEach((model, id) => current.set(id, model));
    return () => {
      modelByRootId.forEach((model, id) => {
        if (current.get(id) === model) current.delete(id);
      });
    };
  }, [modelByRootId, viewModelByRootRef]);
  return {
    hasRenderedCards: singleRoom ? models.length > 0 : !!hasCard && visibleIds.some(hasCard),
    renderRow: (id: string, ref: RefObject<HTMLDivElement | null>) => {
      const model = modelByRootId.get(id);
      return !singleRoom || model ? renderCard(id, ref, model) : null;
    },
  };
}
