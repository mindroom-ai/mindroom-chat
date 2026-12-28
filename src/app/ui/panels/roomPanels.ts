import { useCallback, useEffect, useRef, useState } from 'react';
import { useLatestRef } from '../../lib/hooks/useLatestRef';

/**
 * Where a room's side panel shows: `beside` the conversation (resizable), `filled` across the room
 * in the conversation's place, or `folded` to a tab at the room's edge, still open.
 */
export type PanelLayout = 'beside' | 'filled' | 'folded';

export type PanelMode = 'local' | 'presentation';

/** One of a room's side panels, as the rule between them sees it. */
export type RoomPanel = {
  /** Names the panel to the rule and to the place it shows in. */
  id: string;
  scope?: string;
  /** Whether its own state has it open; it shows unless an open panel listed before it does. */
  open: boolean;
  /** Closes it, leaving preferences alone in presentation mode. */
  close: (mode?: PanelMode) => void;
  /** The panels it stays open behind, hidden, when they open; any other panel closes it. */
  yieldsTo?: readonly string[];
  /**
   * Its state also opens it from outside the room (the call, from a ring or a call started
   * elsewhere); such an opening closes the others as a request in the room would.
   */
  opensElsewhere?: boolean;
};

/** The layout of each panel, by its scope or room. */
type Layouts = Readonly<Record<string, Readonly<Record<string, PanelLayout>>>>;

/**
 * `id` opened: beside the conversation, which is what no layout means, in every room; what it was
 * before no longer holds.
 */
const opened = (layouts: Layouts, id: string, scope?: string): Layouts => ({
  ...layouts,
  [id]: scope === undefined ? {} : { ...layouts[id], [scope]: 'beside' },
});

/** Closes every panel but `id` that does not yield to it. */
const makeRoomFor = (panels: readonly RoomPanel[], id: string, mode: PanelMode) =>
  panels.forEach((panel) => {
    if (panel.id !== id && !panel.yieldsTo?.includes(id)) panel.close(mode);
  });

/**
 * The rule of a room's side panels: one shows at a time, the first open one in the order of
 * `panels`. `request(id, show)` opens one: it closes every other panel that does not yield to it,
 * then calls `show`, which opens it in its own state.
 * Presentation requests leave saved preferences alone.
 *
 * Each panel has a layout by room or by its own scope. Opening from anywhere resets only the
 * named scope, or all rooms for a room-wide panel. Opening an already filled panel leaves it so. The layout
 * `setLayout` gives a panel stays while it stays open, also while another panel or another
 * conversation hides it.
 */
export function useRoomPanels<Panel extends RoomPanel>(room: string, panels: readonly Panel[]) {
  // Read as it renders, so code that runs before the room's own effects (a plugin's layout effect)
  // acts on the room shown.
  const latest = useLatestRef({ room, panels });
  const [layouts, setLayouts] = useState<Layouts>({});
  const setLayout = useCallback(
    (id: string, layout: PanelLayout) => {
      const { room: here, panels: current } = latest.current;
      const scope = current.find((panel) => panel.id === id)?.scope ?? here;
      setLayouts((all) => ({ ...all, [id]: { ...all[id], [scope]: layout } }));
    },
    [latest]
  );
  const request = useCallback(
    (id: string, show: () => void, mode: PanelMode = 'local') => {
      const { room: here, panels: current } = latest.current;
      makeRoomFor(current, id, mode);
      const panel = current.find((panel) => panel.id === id);
      setLayouts((all) =>
        panel?.open && all[id]?.[panel.scope ?? here] === 'filled'
          ? all
          : opened(all, id, panel?.scope)
      );
      show();
    },
    [latest]
  );

  // The panels open when each room last showed: a panel already open when its room shows again
  // did not open elsewhere.
  const wasOpen = useRef<Record<string, ReadonlySet<string>>>({});
  useEffect(() => {
    const open = new Set(panels.filter((panel) => panel.open).map((panel) => panel.id));
    const before = wasOpen.current[room] ?? open;
    wasOpen.current[room] = open;
    panels.forEach((panel) => {
      if (panel.opensElsewhere && panel.open && !before.has(panel.id)) {
        makeRoomFor(panels, panel.id, 'local');
        setLayouts((all) => opened(all, panel.id));
      }
    });
  });

  const shown = panels.find((panel) => panel.open);
  // A panel that has just opened elsewhere shows beside the conversation from its first render; the
  // effect above then keeps it so.
  const openedElsewhere = !!shown?.opensElsewhere && !wasOpen.current[room]?.has(shown.id);
  const layout =
    (shown && !openedElsewhere && layouts[shown.id]?.[shown.scope ?? room]) || 'beside';
  return { shown, layout, setLayout, request };
}
