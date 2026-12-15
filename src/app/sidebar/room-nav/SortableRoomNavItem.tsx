import React, { ComponentProps, CSSProperties } from 'react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { SidebarRowDragSource } from '../../ui/sidebar/Sidebar.css';
import { animateSortableLayoutDuringDrag } from '../../lib/sortableDrag';
import { RoomNavItem } from './RoomNavItem';

export type SortableRoomNavItemData = {
  roomId: string;
  parentSpaceId: string;
};

export const makeRoomSortableId = (parentSpaceId: string, roomId: string): string =>
  `${parentSpaceId}::${roomId}`;

export const parseRoomSortableId = (sortableId: string): SortableRoomNavItemData | undefined => {
  const separatorIndex = sortableId.indexOf('::');
  if (separatorIndex <= 0) return undefined;

  return {
    parentSpaceId: sortableId.slice(0, separatorIndex),
    roomId: sortableId.slice(separatorIndex + 2),
  };
};

type SortableRoomNavItemProps = ComponentProps<typeof RoomNavItem> & {
  parentSpaceId: string;
};

const sortableStyle = (
  transform: ReturnType<typeof useSortable>['transform'],
  transition: ReturnType<typeof useSortable>['transition'],
  dragging: boolean
): CSSProperties => ({
  transform: CSS.Transform.toString(transform),
  transition,
  opacity: dragging ? 0.45 : undefined,
});

export function SortableRoomNavItem({ parentSpaceId, room, ...props }: SortableRoomNavItemProps) {
  const { listeners, setActivatorNodeRef, setNodeRef, transform, transition, isDragging } =
    useSortable({
      id: makeRoomSortableId(parentSpaceId, room.roomId),
      animateLayoutChanges: animateSortableLayoutDuringDrag,
      data: {
        roomId: room.roomId,
        parentSpaceId,
      } satisfies SortableRoomNavItemData,
    });

  // Portaled menus and row buttons must not activate dragging. Let their keys still reach the
  // controls and the page's shortcuts.
  const rowTarget = ({ currentTarget, target }: React.SyntheticEvent<HTMLElement>) =>
    target instanceof Element && currentTarget.contains(target) ? target : undefined;
  const rowListeners =
    listeners &&
    Object.fromEntries(
      Object.entries(listeners).map(([name, listener]) => [
        name,
        (evt: React.SyntheticEvent<HTMLElement>) => {
          const target = rowTarget(evt);
          if (target && !target.closest('button')) listener(evt);
        },
      ])
    );

  return (
    <div
      ref={(node) => {
        setNodeRef(node);
        setActivatorNodeRef(node);
      }}
      className={SidebarRowDragSource}
      style={sortableStyle(transform, transition, isDragging)}
      data-room-id={room.roomId}
      onPointerDownCapture={(event) => {
        if (rowTarget(event)?.closest('button')) event.stopPropagation();
      }}
      // The row's own controls stay focusable instead of the drag wrapper.
      {...rowListeners}
    >
      <RoomNavItem room={room} {...props} />
    </div>
  );
}
