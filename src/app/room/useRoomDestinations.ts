import { useEffect, useLayoutEffect } from 'react';
import { useAtomValue, useStore } from 'jotai';
import type { MatrixEvent, Room } from 'matrix-js-sdk';
import {
  matchesComputerAgentIdentifier,
  type DestinationBinding,
  type DestinationRequest,
  type ResolvedDestination,
} from '../destinations/destinationRegistry';
import {
  destinationNoticeAtom,
  pendingRoomDestinationAtom,
  useDestinationNavigator,
  type RoomDestinationHost,
} from '../navigation/destinationContext';
import { openRoomSettingsDestination } from '../navigation/roomSettingsState';
import { openRoomDestinationDialog } from '../navigation/roomDestinationDialogs';
import { readChatUiAction } from '../matrix/protocol/chatUiProtocol';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useSpaceOptionally } from '../matrix/hooks/useSpace';
import type { IPowerLevels } from '../matrix/hooks/usePowerLevels';
import { usePinnedEventIds } from '../event-store/threads/useThreadPinning';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { useSettingValue } from '../preferences/useSettingValue';
import { settingsAtom } from '../preferences/settings';
import type { ComputerAgent } from '../computer/types';
import {
  getSubagentRunStore,
  runsStartedIn,
  subagentConversation,
} from '../messages/live/subagentRunStore';
import { useOpenCanvasById } from '../canvas/canvasIndex';
import type { RoomPanel } from '../ui/panels/roomPanels';
import {
  openRoomActionDestination,
  ROOM_ACTION_DIALOGS,
  useNewSubRoomAvailability,
  useRoomInviteAllowed,
} from './roomActionDialogs';
import { useRoomActionDialog } from './useRoomActionDialog';

type DestinationPanel = Pick<RoomPanel, 'id' | 'open'> & {
  destination: DestinationBinding;
  show?: () => void;
};

type RoomDestinations = {
  room: Room;
  threadId?: string;
  routedThreadId?: string;
  routeReady: boolean;
  hasMindroomAgents: boolean;
  classic: boolean;
  powerLevels: IPowerLevels;
  panels: readonly DestinationPanel[];
  request: (id: string, show: () => void) => void;
  showWorkflow?: () => void;
  computer: {
    agents: readonly ComputerAgent[];
    open: boolean;
    controlling: boolean;
    controlledAgent?: string;
    toggle: () => void;
    show: (userId: string) => void;
  };
  canvas: {
    enabled: boolean;
    inCall: boolean;
    firstId?: string;
    loadContext: string;
    show: (event: MatrixEvent, filled?: boolean) => void;
  };
};

/** Exposes the mounted room's existing opening actions, without changing how it presents them. */
export function useRoomDestinations({
  room,
  threadId,
  routedThreadId,
  routeReady,
  hasMindroomAgents,
  classic,
  powerLevels,
  panels,
  request,
  showWorkflow,
  computer,
  canvas,
}: RoomDestinations) {
  const { roomId } = room;
  const mx = useMatrixClient();
  const ownUserId = mx.getSafeUserId();
  const spaceId = useSpaceOptionally()?.roomId;
  const store = useStore();
  const destinations = useDestinationNavigator();
  const { registerRoom } = destinations;
  const { controlling, controlledAgent } = computer;
  const { dialog, showDialog } = useRoomActionDialog(`${roomId}\n${threadId ?? ''}`);
  const canInvite = useRoomInviteAllowed(room, ownUserId, powerLevels);
  const subRoom = useNewSubRoomAvailability(room);
  const developerTools = useSettingValue(settingsAtom, 'developerTools');
  const pinCount = usePinnedEventIds(room).length;

  const panelFor = (id: string) =>
    panels.find(({ destination }) => 'id' in destination && destination.id === id);
  const findComputer = (target: ResolvedDestination, intent: DestinationRequest) => {
    // Registry acceptance of the sender's short name never selects a different agent's computer.
    if (intent.initiator === 'agent')
      return computer.agents.find(({ userId }) => userId === intent.senderAgentUserId);
    const identifier = target.params.agent;
    if (!identifier) return computer.agents[0];
    const matches = computer.agents.filter(({ userId }) =>
      matchesComputerAgentIdentifier(userId, identifier)
    );
    return matches.length === 1 ? matches[0] : undefined;
  };
  const canvasId = (target: ResolvedDestination) => target.params.eventId ?? canvas.firstId;
  const loadCanvas = useOpenCanvasById(
    mx,
    room,
    canvas.loadContext,
    (event, intent: DestinationRequest) => {
      if (event) destinations.open({ ...intent, canvasEvent: event });
      else store.set(destinationNoticeAtom, 'unavailable');
    }
  );

  const evaluate: RoomDestinationHost['evaluate'] = (target, intent) => {
    const { id } = target;
    if (id === 'room/panel/computer' && !findComputer(target, intent)) return 'unavailable';
    if (id === 'room/panel/canvas') {
      const eventId = canvasId(target);
      if (!canvas.enabled || canvas.inCall || !eventId) return 'unavailable';
      if (intent.canvasEvent) {
        const action = readChatUiAction(intent.canvasEvent, ownUserId, room);
        if (
          intent.canvasEvent.getId() !== eventId ||
          action?.action !== 'show_canvas' ||
          action.threadId !== threadId
        )
          return 'unavailable';
      }
    }
    if (id === 'room/panel/workflow' && !showWorkflow) return 'unavailable';
    if (id === 'room/panel/subagents') {
      if (!hasMindroomAgents) return 'unavailable';
      const scope = subagentConversation(threadId, classic);
      if (!panelFor(id)?.open && !runsStartedIn(getSubagentRunStore(mx).runs(roomId), scope).length)
        return 'unavailable';
    }
    if (target.definition.kind === 'plugin_panel' && !panelFor(id)) return 'pluginUnavailable';
    if (
      !hasMindroomAgents &&
      (id === 'room/settings/mindroom' || id === 'room/dialog/triggers' || id === 'room/dialog/schedules')
    )
      return 'unavailable';
    if (id === 'room/settings/developer-tools' && !developerTools) return 'unavailable';
    if (id === 'room/dialog/pins' && !pinCount) return 'unavailable';
    if (id === ROOM_ACTION_DIALOGS.invite && !canInvite) return 'permission';
    if (id === ROOM_ACTION_DIALOGS.newSubRoom && (!subRoom.offered || subRoom.refusal))
      return 'permission';
    return undefined;
  };
  const open: RoomDestinationHost['open'] = (target, intent) => {
    const { id } = target;
    if (
      openRoomSettingsDestination(store, roomId, target) ||
      openRoomDestinationDialog(store, roomId, target, intent.opener, threadId) ||
      openRoomActionDestination(id, { room, spaceId, threadId, opener: intent.opener }, showDialog)
    )
      return;
    switch (id) {
      case 'room/panel/computer': {
        const agent = findComputer(target, intent);
        if (intent.initiator !== 'agent' && !target.params.agent) {
          if (!computer.open) request('computer', computer.toggle);
        } else if (agent) request('computer', () => computer.show(agent.userId));
        return;
      }
      case 'room/panel/canvas': {
        const eventId = canvasId(target);
        if (intent.canvasEvent) canvas.show(intent.canvasEvent, intent.fillCanvas);
        else if (eventId) loadCanvas(eventId, { ...intent, params: { ...target.params, eventId } });
        return;
      }
      case 'room/panel/workflow':
        showWorkflow?.();
        return;
      default: {
        const panel = panelFor(id);
        if (panel?.show) request(panel.id, panel.show);
        else store.set(destinationNoticeAtom, 'unavailable');
      }
    }
  };
  const handlers = useLatestRef({ evaluate, open });
  useLayoutEffect(
    () =>
      registerRoom({
        roomId,
        threadId,
        controlling,
        controlledAgent,
        evaluate: (target, intent) => handlers.current.evaluate(target, intent),
        open: (target, intent) => handlers.current.open(target, intent),
      }),
    [registerRoom, roomId, threadId, controlling, controlledAgent, handlers]
  );
  const pending = useAtomValue(pendingRoomDestinationAtom);
  useEffect(() => {
    // A route to another thread of the mounted room may not have committed yet.
    if (!routeReady || !pending || !('destination' in pending)) return;
    if (pending.roomId !== roomId || pending.threadId !== routedThreadId) return;
    if (store.get(pendingRoomDestinationAtom) !== pending) return;
    store.set(pendingRoomDestinationAtom, undefined);
    const denial =
      pending.threadId !== threadId
        ? 'roomUnavailable'
        : (destinations.evaluate(pending.request) ??
          handlers.current.evaluate(pending.destination, pending.request));
    if (denial) store.set(destinationNoticeAtom, denial);
    else handlers.current.open(pending.destination, pending.request);
  }, [destinations, handlers, pending, roomId, routeReady, routedThreadId, store, threadId]);
  return dialog;
}
