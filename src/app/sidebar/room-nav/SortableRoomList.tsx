import React, {
  type ComponentProps,
  type ReactNode,
  type RefObject,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  type CollisionDetection,
  DndContext,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  MouseSensor,
  type UniqueIdentifier,
  closestCenter,
  pointerWithin,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import { SortableContext } from '@dnd-kit/sortable';
import { preventClickDefaultsDuringPointerDrag } from '../../lib/sortableDrag';
import { LongPressTouchSensor } from '../../lib/longPressTouchSensor';
import {
  makeRoomSortableId,
  parseRoomSortableId,
  SortableRoomNavItem,
} from './SortableRoomNavItem';
import { moveRoom, subspaceOrderKey } from './roomOrder';
import { moveStep } from '../../shortcuts/shortcuts';
import * as css from './SortableRoomList.css';

type DropAt = 'above' | 'below';

type RoomListDrag = {
  listId: string;
  /** The room being dragged. */
  dragged?: string;
  /** The row a dragged room would land next to, and on which side. */
  hint?: { roomId: string; at: DropAt };
  /** Whether same-list drag/keyboard reordering is disabled (e.g. Recent activity sort). */
  reorderDisabled?: boolean;
  /** Moves a room one place up (-1) or down (1). */
  moveBy: (roomId: string, step: -1 | 1) => void;
};

const RoomListDragContext = createContext<RoomListDrag | undefined>(undefined);

/**
 * Where a room dragged from `fromId` lands on the row `toId`: it takes that row's place, so it
 * shows above a row it came up to and below a row it came down to.
 */
const dropAt = (roomIds: readonly string[], fromId: string, toId: string): DropAt | undefined => {
  const from = roomIds.indexOf(fromId);
  const to = roomIds.indexOf(toId);
  if (from < 0 || to < 0 || from === to) return undefined;
  return to < from ? 'above' : 'below';
};

/** Rows stay in place while a room is dragged; a line marks where it lands. */
const keepInPlace = () => null;

// The drag library's own announcements are English only and name the rows by their sortable IDs;
// ⌘ or Ctrl with Shift and the arrow keys moves a room from the keyboard instead.
const silent = () => undefined;
const silentAnnouncements = {
  onDragStart: silent,
  onDragOver: silent,
  onDragEnd: silent,
  onDragCancel: silent,
};

const SECTION_PREFIX = 'section:';
const SUBSPACE_DRAG_PREFIX = 'subspace:';

export const makeRoomSectionDroppableId = (spaceId: string): string =>
  `${SECTION_PREFIX}${spaceId}`;

type SectionDroppableData = { kind: 'section'; spaceId: string; subspaceListId?: string };
type DragSource = { kind: 'room' | 'subspace'; listId: string; roomId: string };
type DragActive = DragStartEvent['active'];

const dragSource = ({ id, data }: DragActive): DragSource | undefined => {
  if (typeof id === 'string' && id.startsWith(SUBSPACE_DRAG_PREFIX)) {
    const listId = data.current?.listId as unknown;
    return typeof listId === 'string'
      ? { kind: 'subspace', listId, roomId: id.slice(SUBSPACE_DRAG_PREFIX.length) }
      : undefined;
  }
  const room = parseRoomSortableId(`${id}`);
  return room && { kind: 'room', listId: room.parentSpaceId, roomId: room.roomId };
};

const SubspaceListContext = createContext<
  { listId: string; spaceIds: readonly string[] } | undefined
>(undefined);

const isSectionData = (data: unknown): data is SectionDroppableData =>
  typeof data === 'object' &&
  data !== null &&
  (data as { kind?: unknown }).kind === 'section' &&
  typeof (data as { spaceId?: unknown }).spaceId === 'string';

const sectionSpaceIdOf = (id: UniqueIdentifier | undefined, data: unknown): string | undefined => {
  if (isSectionData(data)) return data.spaceId;
  return typeof id === 'string' && id.startsWith(SECTION_PREFIX)
    ? id.slice(SECTION_PREFIX.length)
    : undefined;
};

const CLIPPING_OVERFLOW = new Set(['auto', 'scroll', 'hidden', 'clip']);

const clipsOverflow = (style: CSSStyleDeclaration): { x: boolean; y: boolean } => {
  const [shortX = '', shortY = shortX] = style.overflow.trim().split(/\s+/);
  return {
    x: CLIPPING_OVERFLOW.has(style.overflowX || shortX),
    y: CLIPPING_OVERFLOW.has(style.overflowY || shortY),
  };
};

/**
 * Whether `point` falls inside `element`'s visible bounds after intersecting every clipping
 * ancestor (e.g. a scroll viewport above Recently Opened) and excluding any sticky header pinned
 * at the top of a scroll viewport (e.g. `PageScrollHeader`). Returns `true` when `element` is
 * absent so `pointerWithin` falls back to `container.rect.current`.
 */
const isPointerWithinVisibleBounds = (
  element: HTMLElement | null,
  point: { x: number; y: number }
): boolean => {
  if (!element) return true;
  const view = element.ownerDocument.defaultView;
  let { top, bottom, left, right } = element.getBoundingClientRect();
  let child: HTMLElement = element;
  for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
    const style = view?.getComputedStyle(ancestor);
    const clips = style ? clipsOverflow(style) : { x: false, y: false };
    if (clips.x || clips.y) {
      const rect = ancestor.getBoundingClientRect();
      if (clips.x) {
        left = Math.max(left, rect.left);
        right = Math.min(right, rect.right);
      }
      if (clips.y) {
        top = Math.max(top, rect.top);
        bottom = Math.min(bottom, rect.bottom);
        for (let prev = child.previousElementSibling; prev; prev = prev.previousElementSibling) {
          if (view?.getComputedStyle(prev).position === 'sticky') {
            const stickyRect = prev.getBoundingClientRect();
            if (
              stickyRect.height > 0 &&
              stickyRect.width > 0 &&
              stickyRect.left < right &&
              stickyRect.right > left
            ) {
              top = Math.max(top, stickyRect.bottom);
            }
          }
        }
      }
    }
    child = ancestor;
  }
  return (
    left < right &&
    top < bottom &&
    point.x >= left &&
    point.x <= right &&
    point.y >= top &&
    point.y <= bottom
  );
};

type GroupListEntry = {
  roomIds: readonly string[];
  onReorder: (order: string[]) => void;
  reorderDisabled: boolean;
};

type RoomGroupDrag = {
  dragged?: DragSource;
  onReorderSubspaces?: (listId: string, order: string[]) => void;
  hint?: { listId: string; roomId: string; at: DropAt };
  dropTargetSpaceId?: string;
  registerList: (
    listId: string,
    roomIds: readonly string[],
    onReorder: (order: string[]) => void,
    reorderDisabled?: boolean
  ) => () => void;
};

const RoomGroupDragContext = createContext<RoomGroupDrag | undefined>(undefined);

export type SortableRoomGroupProps = {
  /** Whether dragging `roomId` from `sourceSpaceId` into `targetSpaceId` is allowed. */
  canMoveRoom?: (sourceSpaceId: string, targetSpaceId: string, roomId: string) => boolean;
  /** Called when a room is dropped onto another eligible section. */
  onMoveRoom?: (
    sourceSpaceId: string,
    targetSpaceId: string,
    roomId: string
  ) => void | Promise<void>;
  onReorderSubspaces?: RoomGroupDrag['onReorderSubspaces'];
  children: ReactNode;
};

/**
 * Shared drag context for sibling `SortableRoomList` sections: drags inside a section reorder its
 * rows, while drags onto another eligible section container move the room into that section.
 */
export function SortableRoomGroup({
  canMoveRoom,
  onMoveRoom,
  onReorderSubspaces,
  children,
}: SortableRoomGroupProps) {
  const [dragged, setDragged] = useState<RoomGroupDrag['dragged']>();
  const [hint, setHint] = useState<RoomGroupDrag['hint']>();
  const [dropTargetSpaceId, setDropTargetSpaceId] = useState<string>();
  const listsRef = useRef(new Map<string, GroupListEntry>());
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(LongPressTouchSensor)
  );

  const registerList = useCallback<RoomGroupDrag['registerList']>(
    (listId, roomIds, onReorder, reorderDisabled = false) => {
      const entry: GroupListEntry = { roomIds, onReorder, reorderDisabled };
      listsRef.current.set(listId, entry);
      return () => {
        if (listsRef.current.get(listId) === entry) listsRef.current.delete(listId);
      };
    },
    []
  );

  const canMoveTo = (sourceId: string, targetId: string, roomId: string) =>
    targetId !== sourceId && Boolean(canMoveRoom?.(sourceId, targetId, roomId));

  const collisionDetection: CollisionDetection = (args) => {
    const from = dragSource(args.active);
    if (!from) return [];
    const reorderDisabled = Boolean(listsRef.current.get(from.listId)?.reorderDisabled);
    const sourceRows = () =>
      args.droppableContainers.filter(
        (c) => parseRoomSortableId(`${c.id}`)?.parentSpaceId === from.listId
      );

    const sections = args.droppableContainers.filter((c) => isSectionData(c.data.current));
    if (sections.length === 0) {
      return from.kind === 'subspace' || reorderDisabled
        ? []
        : closestCenter({ ...args, droppableContainers: sourceRows() });
    }
    const pointer = args.pointerCoordinates;
    if (!pointer) return [];

    const visibleSections = sections.filter((c) =>
      isPointerWithinVisibleBounds(c.node.current, pointer)
    );
    // When sections are nested (sub-space inside sub-space), prefer the innermost hit section.
    const hitSections = pointerWithin({ ...args, droppableContainers: visibleSections });
    const containerById = new Map(visibleSections.map((c) => [c.id, c]));
    const hitSection = hitSections.reduce<(typeof hitSections)[number] | undefined>(
      (best, candidate) => {
        if (!best) return candidate;
        const bestNode = containerById.get(best.id)?.node.current;
        const candidateNode = containerById.get(candidate.id)?.node.current;
        if (bestNode && candidateNode && bestNode.contains(candidateNode)) return candidate;
        return best;
      },
      undefined
    );
    if (!hitSection) return [];
    const hitContainer = containerById.get(hitSection.id);
    const data = hitContainer?.data.current;
    if (from.kind === 'subspace') {
      return isSectionData(data) && data.subspaceListId === from.listId ? [hitSection] : [];
    }
    const targetSpaceId = sectionSpaceIdOf(hitSection.id, data);
    if (!targetSpaceId) return [];
    if (targetSpaceId === from.listId) {
      return reorderDisabled ? [] : closestCenter({ ...args, droppableContainers: sourceRows() });
    }
    return canMoveTo(from.listId, targetSpaceId, from.roomId) ? [hitSection] : [];
  };

  const handleDragStart = (event: DragStartEvent) => {
    preventClickDefaultsDuringPointerDrag(event.activatorEvent);
    setDragged(dragSource(event.active));
  };
  const endDrag = () => {
    setDragged(undefined);
    setHint(undefined);
    setDropTargetSpaceId(undefined);
  };
  const dropDestination = (active: DragActive, over: DragOverEvent['over']) => {
    const from = dragSource(active);
    if (!from || !over) return {};
    const data = over.data.current;
    const targetSpaceId = sectionSpaceIdOf(over.id, data);
    if (
      from.kind === 'room' &&
      targetSpaceId &&
      canMoveTo(from.listId, targetSpaceId, from.roomId)
    ) {
      return { from, targetSpaceId };
    }
    const to = parseRoomSortableId(`${over.id}`);
    const toId =
      from.kind === 'subspace'
        ? isSectionData(data) && data.subspaceListId === from.listId
          ? data.spaceId
          : undefined
        : !targetSpaceId && to?.parentSpaceId === from.listId
          ? to.roomId
          : undefined;
    const list = listsRef.current.get(from.listId);
    const at =
      toId && list && !list.reorderDisabled ? dropAt(list.roomIds, from.roomId, toId) : undefined;
    return { from, reorder: toId && list && at ? { toId, list, at } : undefined };
  };
  const handleDragOver = ({ active, over }: DragOverEvent) => {
    const { from, reorder, targetSpaceId } = dropDestination(active, over);
    setDropTargetSpaceId(targetSpaceId);
    setHint(
      from && reorder ? { listId: from.listId, roomId: reorder.toId, at: reorder.at } : undefined
    );
  };
  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    endDrag();
    const { from, reorder, targetSpaceId } = dropDestination(active, over);
    if (!from) return;
    if (targetSpaceId) void onMoveRoom?.(from.listId, targetSpaceId, from.roomId);
    if (reorder) {
      const { list, toId } = reorder;
      list.onReorder(moveRoom(list.roomIds, from.roomId, list.roomIds.indexOf(toId)));
    }
  };

  const activeDropTargetSpaceId =
    dragged?.kind === 'room' &&
    dropTargetSpaceId &&
    canMoveTo(dragged.listId, dropTargetSpaceId, dragged.roomId)
      ? dropTargetSpaceId
      : undefined;

  const group = useMemo<RoomGroupDrag>(
    () => ({
      dragged,
      hint,
      dropTargetSpaceId: activeDropTargetSpaceId,
      registerList,
      onReorderSubspaces,
    }),
    [dragged, hint, activeDropTargetSpaceId, registerList, onReorderSubspaces]
  );

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collisionDetection}
      onDragStart={handleDragStart}
      onDragOver={handleDragOver}
      onDragEnd={handleDragEnd}
      onDragCancel={endDrag}
      accessibility={{ announcements: silentAnnouncements }}
    >
      <RoomGroupDragContext value={group}>{children}</RoomGroupDragContext>
    </DndContext>
  );
}

/**
 * Registers a section container (`NavCategory`) as a drop target for cross-section room moves
 * inside a `SortableRoomGroup`.
 */
export function useRoomSectionDrop(spaceId: string) {
  const group = useContext(RoomGroupDragContext);
  const subspaceList = useContext(SubspaceListContext);
  const { setNodeRef } = useDroppable({
    id: makeRoomSectionDroppableId(spaceId),
    disabled: !group,
    data: {
      kind: 'section',
      spaceId,
      subspaceListId: subspaceList?.listId,
    } satisfies SectionDroppableData,
  });
  const active = group?.dropTargetSpaceId === spaceId;
  const hint = group?.hint;
  const at =
    subspaceList && hint?.listId === subspaceList.listId && hint.roomId === spaceId
      ? hint.at
      : undefined;
  return {
    ref: setNodeRef,
    className: at ? `${css.SectionDropTarget} ${css.RoomDropHint({ at })}` : css.SectionDropTarget,
    'data-drop-at': at,
    'data-section-drop-target': active ? 'true' : undefined,
  };
}

/** Registers the rendered sibling list, not the Matrix parent's child list. */
export function SortableSubspaceList({
  parentId,
  spaceIds,
  children,
}: {
  parentId: string;
  spaceIds: readonly string[];
  children: ReactNode;
}) {
  const { registerList, onReorderSubspaces } = useContext(RoomGroupDragContext) ?? {};
  const listId = subspaceOrderKey(parentId);
  useEffect(() => {
    if (!onReorderSubspaces) return;
    return registerList?.(listId, spaceIds, (order) => onReorderSubspaces(listId, order));
  }, [listId, onReorderSubspaces, registerList, spaceIds]);
  return (
    <SubspaceListContext value={onReorderSubspaces ? { listId, spaceIds } : undefined}>
      {children}
    </SubspaceListContext>
  );
}

/** The name/avatar is the only drag activator and keyboard reorder control in a section. */
export function useSubspaceDrag(spaceId: string, button: RefObject<HTMLButtonElement | null>) {
  const list = useContext(SubspaceListContext);
  const group = useContext(RoomGroupDragContext);
  const { listeners, setNodeRef, isDragging } = useDraggable({
    id: `${SUBSPACE_DRAG_PREFIX}${spaceId}`,
    disabled: !list || list.spaceIds.length < 2,
    data: { listId: list?.listId },
  });
  const restoreFocus = useRef(false);
  useLayoutEffect(() => {
    if (!restoreFocus.current) return;
    restoreFocus.current = false;
    button.current?.focus({ preventScroll: true });
    // The sidebar viewport's scroll padding keeps the name below its sticky header.
    button.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [button, list]);
  const ref = useCallback(
    (node: HTMLButtonElement | null) => {
      button.current = node;
      setNodeRef(node);
    },
    [button, setNodeRef]
  );
  const onKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    const step = moveStep(event.nativeEvent);
    if (!step || !list || !group?.onReorderSubspaces) return;
    const from = list.spaceIds.indexOf(spaceId);
    const to = from + step;
    event.preventDefault();
    if (from < 0 || to < 0 || to >= list.spaceIds.length) return;
    restoreFocus.current = true;
    group.onReorderSubspaces(list.listId, moveRoom(list.spaceIds, spaceId, to));
  };
  return {
    ref,
    isDragging,
    nameProps: { ...listeners, onKeyDown, style: isDragging ? { opacity: 0.45 } : undefined },
  };
}

type SortableRoomListProps = {
  /** The list's ID in the saved order: `home` or the space's room ID. */
  listId: string;
  /** The rooms in the order the section shows them. */
  roomIds: string[];
  /** Called with the list's new order after a drop or a keyboard move. */
  onReorder: (order: string[]) => void;
  /** Suppresses same-list drop hints, drop reorder, and keyboard reorder while keeping cross-section drag. */
  reorderDisabled?: boolean;
  children: ReactNode;
};

function SortableRoomListInner({
  listId,
  roomIds,
  onReorder,
  reorderDisabled = false,
  children,
}: SortableRoomListProps) {
  const group = useContext(RoomGroupDragContext);
  if (!group) throw new Error('SortableRoomListInner must be inside a SortableRoomGroup');
  const { registerList } = group;
  useEffect(
    () => registerList(listId, roomIds, onReorder, reorderDisabled),
    [registerList, listId, roomIds, onReorder, reorderDisabled]
  );

  const drag: RoomListDrag = {
    listId,
    dragged: group.dragged?.listId === listId ? group.dragged.roomId : undefined,
    hint: group.hint?.listId === listId ? group.hint : undefined,
    reorderDisabled,
    moveBy: (roomId, step) => {
      if (reorderDisabled) return;
      const toIndex = roomIds.indexOf(roomId) + step;
      if (toIndex < 0 || toIndex >= roomIds.length || roomIds[toIndex] === roomId) return;
      onReorder(moveRoom(roomIds, roomId, toIndex));
    },
  };

  return (
    <SortableContext
      items={roomIds.map((roomId) => makeRoomSortableId(listId, roomId))}
      strategy={keepInPlace}
    >
      <RoomListDragContext value={drag}>{children}</RoomListDragContext>
    </SortableContext>
  );
}

/**
 * A room section whose rows (`SortableRoomRow`) move by drag and drop, the mouse after a short
 * move and a finger that moves on after a long press, or one place at a time with ⌘ or Ctrl, Shift
 * and the up or down arrow key on a row's link. Inside a `SortableRoomGroup`, it shares the
 * group's `DndContext` instead of nesting one.
 */
export function SortableRoomList(props: SortableRoomListProps) {
  const group = useContext(RoomGroupDragContext);
  if (group) return <SortableRoomListInner {...props} />;
  return (
    <SortableRoomGroup>
      <SortableRoomListInner {...props} />
    </SortableRoomGroup>
  );
}

type SortableRoomRowProps = Omit<ComponentProps<typeof SortableRoomNavItem>, 'parentSpaceId'>;

/** A room row of a `SortableRoomList`. */
export function SortableRoomRow(props: SortableRoomRowProps) {
  const drag = useContext(RoomListDragContext);
  const { roomId } = props.room;
  if (!drag) throw new Error('SortableRoomRow must be inside a SortableRoomList');
  const at = drag.hint?.roomId === roomId ? drag.hint.at : undefined;

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (drag.reorderDisabled) return;
    const step = moveStep(event.nativeEvent);
    if (!step) return;
    // Only the room link reorders. Disclosures and portaled menus can pass their own keys through.
    const link = event.target instanceof Element && event.target.closest('a[href]');
    if (!link || !event.currentTarget.contains(link)) return;
    event.preventDefault();
    drag.moveBy(roomId, step);
  };

  return (
    <div
      className={css.RoomDropHint({ at, dragged: drag.dragged === roomId })}
      data-drop-at={at}
      onKeyDown={handleKeyDown}
    >
      <SortableRoomNavItem
        parentSpaceId={drag.listId}
        dragging={drag.dragged === roomId}
        {...props}
      />
    </div>
  );
}
