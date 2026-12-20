import type { Dispatch, SetStateAction } from 'react';

export type CanvasFindTitle = readonly [title: string, framed: boolean];
export const canvasFindCaption = ([title, framed]: CanvasFindTitle, label: string) =>
  !framed && label.includes(title) ? label : title;

export type CanvasSlot = {
  kind: 'notice' | 'answer';
  node: HTMLDivElement;
  setInlineCanvasCount?: Dispatch<SetStateAction<number>>;
};

// An answer outside the virtual window still owns its row geometry, but not a running page.
// A removed answer instead returns to the notice, whose row mounts on the next commit.
export type CanvasLocation = CanvasSlot | 'offscreen' | 'returning';

type Entry = {
  slots: Set<CanvasSlot>;
  location?: CanvasLocation;
  canYield?: () => boolean;
};

/** Only real rendered destinations register here. One location per original notice. */
export const createCanvasPlacementSlots = () => {
  const entries = new Map<string, Entry>();
  const listeners = new Set<() => void>();
  let placedCanvases: ReadonlyMap<string, CanvasFindTitle | undefined> = new Map();
  const isPlaced = (location: CanvasLocation | undefined) =>
    location === 'offscreen' || (typeof location === 'object' && location.kind === 'answer');
  const setLocation = (id: string, entry: Entry, next?: CanvasLocation) => {
    const previous = entry.location;
    if (previous === next) return;
    entry.location = next;
    if (isPlaced(previous) || isPlaced(next)) {
      const placed = new Map(placedCanvases);
      if (isPlaced(next)) placed.set(id, undefined);
      else placed.delete(id);
      placedCanvases = placed;
    }
    listeners.forEach((notify) => notify());
  };
  const unused = (id: string, entry: Entry) => {
    if (!entry.location && !entry.slots.size && !entry.canYield) entries.delete(id);
  };
  const select = (entry: Entry) => {
    const current = typeof entry.location === 'object' ? entry.location : undefined;
    if (current?.kind === 'answer' && entry.slots.has(current)) return current;
    let notice: CanvasSlot | undefined;
    let answer: CanvasSlot | undefined;
    for (const slot of entry.slots) {
      if (slot.kind === 'notice') notice ??= slot;
      else answer ??= slot;
    }
    if (notice && current === notice) {
      const { node } = notice;
      if (node.contains(node.ownerDocument.activeElement) || entry.canYield?.() === false)
        return notice;
    }
    return answer ?? notice;
  };
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    locationOf: (id: string) => entries.get(id)?.location,
    getPlacedCanvases: () => placedCanvases,
    reportTitle: (id: string, slot: CanvasSlot, title: string, framed: boolean) => {
      if (slot.kind !== 'answer' || entries.get(id)?.location !== slot) return;
      const previous = placedCanvases.get(id);
      if (previous?.[0] === title && previous[1] === framed) return;
      placedCanvases = new Map(placedCanvases).set(id, [title, framed]);
      listeners.forEach((notify) => notify());
    },
    register: (id: string, slot: CanvasSlot, evicted: () => boolean) => {
      let entry = entries.get(id);
      if (!entry) {
        entry = { slots: new Set() };
        entries.set(id, entry);
      }
      entry.slots.add(slot);
      setLocation(id, entry, select(entry));
      return () => {
        entry.slots.delete(slot);
        if (entry.location !== slot) return;
        setLocation(
          id,
          entry,
          select(entry) ??
            (slot.kind === 'answer' ? (evicted() ? 'offscreen' : 'returning') : undefined)
        );
        unused(id, entry);
      };
    },
    /** Let the running host protect actual work when an answer slot first appears. */
    protect: (id: string, canYield: () => boolean) => {
      const entry = entries.get(id);
      if (!entry) return undefined;
      entry.canYield = canYield;
      return () => {
        entry.canYield = undefined;
        if (entry.location === 'returning' && !entry.slots.size) setLocation(id, entry);
        unused(id, entry);
      };
    },
    reconcile: (ids: Iterable<string>) => {
      for (const id of ids) {
        const entry = entries.get(id);
        if (entry?.location !== 'offscreen') continue;
        setLocation(id, entry);
        unused(id, entry);
      }
    },
  };
};
