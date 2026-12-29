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
  /** A conversation-owned panel keeps layout with its record, not in the room layout map. */
  layout?: PanelLayout;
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

/** The layout of each room-wide panel, by room. */
type Layouts = Readonly<Record<string, Readonly<Record<string, PanelLayout>>>>;

/** Closes every panel but `id` that does not yield to it. */
const makeRoomFor = (panels: readonly RoomPanel[], id: string, mode: PanelMode) =>
  panels.forEach((panel) => {
    if (panel.id !== id && !panel.yieldsTo?.includes(id)) panel.close(mode);
  });

/** Makes room across a conversation change without closing the outgoing conversation's panel. */
export const makeRoomAmongRoomWidePanels = (panels: readonly RoomPanel[], id: string) =>
  makeRoomFor(
    panels.filter((panel) => panel.layout === undefined),
    id,
    'local'
  );

/**
 * The rule of a room's side panels: one shows at a time, the first open one in the order of
 * `panels`. `request(id, show)` opens one: it closes every other panel that does not yield to it,
 * then calls `show`, which opens it in its own state.
 * Presentation requests leave saved preferences alone.
 *
 * A room-wide panel resets its layout in every room on open, unless it already fills this room.
 * A conversation-owned panel receives its opening layout with its request.
 */
export function useRoomPanels<Panel extends RoomPanel>(
  room: string,
  panels: readonly Panel[],
  owned?: { save: (id: string, request: unknown) => void; layout: (layout: PanelLayout) => void }
) {
  // Read as it renders, so code that runs before the room's own effects (a plugin's layout effect)
  // acts on the room shown.
  const latest = useLatestRef({ room, panels, owned });
  const [layouts, setLayouts] = useState<Layouts>({});
  const setLayout = useCallback(
    (id: string, layout: PanelLayout) => {
      const { room: here, panels: current, owned } = latest.current;
      if (current.find((panel) => panel.id === id)?.layout) owned?.layout(layout);
      else setLayouts((all) => ({ ...all, [id]: { ...all[id], [here]: layout } }));
    },
    [latest]
  );
  const request = useCallback(
    (
      id: string,
      show: (layout: PanelLayout) => void,
      mode: PanelMode = 'local',
      request?: unknown
    ) => {
      const { room: here, panels: current, owned } = latest.current;
      if (mode === 'local') owned?.save(id, request);
      makeRoomFor(current, id, mode);
      const panel = current.find((panel) => panel.id === id);
      if (!panel?.layout)
        setLayouts((all) =>
          panel?.open && all[id]?.[here] === 'filled' ? all : { ...all, [id]: {} }
        );
      show(panel?.open && panel.layout === 'filled' ? 'filled' : 'beside');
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
        owned?.save(panel.id, undefined);
        makeRoomFor(panels, panel.id, 'local');
        setLayouts((all) => ({ ...all, [panel.id]: {} }));
      }
    });
  });

  const shown = panels.find((panel) => panel.open);
  // A panel that has just opened elsewhere shows beside the conversation from its first render; the
  // effect above then keeps it so.
  const openedElsewhere = !!shown?.opensElsewhere && !wasOpen.current[room]?.has(shown.id);
  const layout =
    (shown && !openedElsewhere && (shown.layout ?? layouts[shown.id]?.[room])) || 'beside';
  return { shown, layout, setLayout, request };
}
