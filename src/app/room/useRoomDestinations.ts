import { useCallback, useEffect, useLayoutEffect } from 'react';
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
import {
  hasTransientWork,
  ROOM_TIMELINE_BESIDE_THREAD,
  useUnsavedAnswers,
} from '../navigation/unsavedMessageAnswers';
import { openWorkflowRunPanel, workflowRunPanelAtom } from '../navigation/workflowPanel';
import { agentRoomState } from '../matrix/protocol/agentRoomState';
import {
  isPassiveService,
  MINDROOM_BACKGROUND_JOBS_EVENT,
  parseBackgroundJobsStateEvent,
} from '../matrix/protocol/backgroundJobsContract';
import { readChatUiAction } from '../matrix/protocol/chatUiProtocol';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useSpaceOptionally } from '../matrix/hooks/useSpace';
import type { IPowerLevels } from '../matrix/hooks/usePowerLevels';
import { usePinnedEventIds } from '../event-store/threads/useThreadPinning';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { isTrustedMindroomAgent } from '../matrix/protocol/agentTrustStore';
import { useMemberListSettled } from '../matrix/hooks/useMemberListSettled';
import type { ComputerAgent } from '../computer/types';
import {
  getSubagentRunStore,
  runsStartedIn,
  subagentConversation,
} from '../messages/live/subagentRunStore';
import { useOpenCanvasById } from '../canvas/canvasIndex';
import type { PanelMode, RoomPanel } from '../ui/panels/roomPanels';
import {
  openRoomActionDestination,
  ROOM_ACTION_DIALOGS,
  useNewSubRoomAvailability,
  useRoomInviteAllowed,
} from './roomActionDialogs';
import { useRoomActionDialog } from './useRoomActionDialog';

type DestinationPanel = Pick<RoomPanel, 'id' | 'open'> & {
  covers?: boolean;
  destination: DestinationBinding;
  show?: (mode?: PanelMode) => void;
};

type RoomDestinations = {
  room: Room;
  threadId?: string;
  routedThreadId?: string;
  routeReady: boolean;
  visitId?: string;
  hasMindroomAgents: boolean;
  classic: boolean;
  powerLevels: IPowerLevels;
  panels: readonly DestinationPanel[];
  visiblePanel?: string;
  request: (id: string, show: () => void, mode: PanelMode) => void;
  computer: {
    agents: readonly ComputerAgent[];
    pending?: boolean;
    canDiscoverAgents?: boolean;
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
    openId?: string;
    pending?: boolean;
    loadContext: string;
    show: (event: MatrixEvent, filled?: boolean, mode?: PanelMode) => void;
  };
};

const needsAgent = (id: string) => id === 'room/dialog/triggers' || id === 'room/dialog/schedules';

/** Exposes the mounted room's existing opening actions, without changing how it presents them. */
export function useRoomDestinations({
  room,
  threadId,
  routedThreadId,
  routeReady,
  visitId,
  hasMindroomAgents,
  classic,
  powerLevels,
  panels,
  visiblePanel,
  request,
  computer,
  canvas,
}: RoomDestinations) {
  const { roomId } = room;
  const mx = useMatrixClient();
  const ownUserId = mx.getSafeUserId();
  const spaceId = useSpaceOptionally()?.roomId;
  const store = useStore();
  const unsavedWork = useUnsavedAnswers();
  const destinations = useDestinationNavigator();
  const { registerRoom } = destinations;
  const { controlling, controlledAgent } = computer;
  const { dialog, showDialog } = useRoomActionDialog(`${roomId}\n${threadId ?? ''}`);
  const canInvite = useRoomInviteAllowed(room, ownUserId, powerLevels);
  const subRoom = useNewSubRoomAvailability(room);
  const pinCount = usePinnedEventIds(room).length;

  const panelFor = (id: string) =>
    panels.find(({ destination }) => 'id' in destination && destination.id === id);
  const activeWorkflow = () => {
    if (!routeReady) return undefined;
    // Read live room state at activation, not the jobs bar's retained finished rows.
    const events = agentRoomState(room, MINDROOM_BACKGROUND_JOBS_EVENT, { useRoomAwareTrust: true });
    const runs = new Set<string>();
    for (const job of events.flatMap(parseBackgroundJobsStateEvent)) {
      if (
        job.kind === 'workflow' &&
        job.workflow &&
        job.threadId === (threadId ?? null) &&
        job.status !== 'finished' &&
        !isPassiveService(job)
      )
        runs.add(job.workflow);
    }
    const selected = store.get(workflowRunPanelAtom);
    if (selected?.roomId === roomId && runs.has(selected.run)) return selected.run;
    return runs.size === 1 ? runs.values().next().value : undefined;
  };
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
  const validCanvas = (event: MatrixEvent, id: string) => {
    const action = readChatUiAction(event, ownUserId, room);
    return event.getId() === id && action?.action === 'show_canvas' && action.threadId === threadId;
  };
  const loadCanvas = useOpenCanvasById(
    mx,
    room,
    canvas.loadContext,
    (event, intent: DestinationRequest | { localCanvasId: string }) => {
      if ('localCanvasId' in intent) {
        if (
          event &&
          canvas.enabled &&
          !canvas.inCall &&
          !controlling &&
          validCanvas(event, intent.localCanvasId)
        )
          canvas.show(event, false, 'local');
      } else if (event) destinations.open({ ...intent, canvasEvent: event });
      else store.set(destinationNoticeAtom, 'unavailable');
    }
  );

  const evaluate: RoomDestinationHost['evaluate'] = (target, intent) => {
    const { id } = target;
    if (id === 'room/panel/computer') {
      const agent = findComputer(target, intent);
      if (!agent) return 'unavailable';
      if (
        controlling &&
        intent.initiator !== 'agent' &&
        target.params.agent &&
        agent.userId !== controlledAgent
      )
        return 'locked';
    }
    if (id === 'room/panel/canvas') {
      const eventId = canvasId(target);
      if (!canvas.enabled || canvas.inCall || !eventId) return 'unavailable';
      if (intent.canvasEvent && !validCanvas(intent.canvasEvent, eventId)) return 'unavailable';
    }
    if (id === 'room/panel/workflow' && !activeWorkflow()) return 'unavailable';
    if (id === 'room/panel/subagents') {
      if (!hasMindroomAgents) return 'unavailable';
      const scope = subagentConversation(threadId, classic);
      if (!panelFor(id)?.open && !runsStartedIn(getSubagentRunStore(mx).runs(roomId), scope).length)
        return 'unavailable';
    }
    if (target.definition.kind === 'plugin_panel' && !panelFor(id)) return 'pluginUnavailable';
    if (!hasMindroomAgents && needsAgent(id)) return 'unavailable';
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
    const panel = panelFor(id);
    const run = id === 'room/panel/workflow' ? activeWorkflow() : undefined;
    const canvasEventId = id === 'room/panel/canvas' ? canvasId(target) : undefined;
    const coversConversation = panel?.covers || (id === 'room/panel/canvas' && intent.fillCanvas);
    const replacesContent =
      (canvasEventId !== undefined && canvasEventId !== canvas.openId) ||
      (run !== undefined && run !== store.get(workflowRunPanelAtom)?.run);
    if (
      panel &&
      (intent.returnToOrigin || intent.initiator === 'agent') &&
      hasTransientWork(store.get(unsavedWork), (owner) => {
        // Revealing a side panel can leave only the thread's column mounted.
        if (owner.panel === ROOM_TIMELINE_BESIDE_THREAD && visiblePanel !== panel.id) return true;
        if (owner.panel === undefined || owner.panel === ROOM_TIMELINE_BESIDE_THREAD) {
          // Covering the conversation hides the composer. A canvas can also replace its inline host.
          if (coversConversation) return true;
          return canvasEventId !== undefined && owner.canvasId === canvasEventId;
        }
        return panels.some(
          ({ id, open }) => open && id === owner.panel && (id !== panel.id || replacesContent)
        );
      })
    ) {
      store.set(destinationNoticeAtom, 'unfinishedWork');
      return;
    }
    switch (id) {
      case 'room/panel/computer': {
        const agent = findComputer(target, intent);
        if (intent.initiator !== 'agent' && !target.params.agent) {
          request('computer', computer.open ? () => undefined : computer.toggle, 'presentation');
        } else if (agent) request('computer', () => computer.show(agent.userId), 'presentation');
        return;
      }
      case 'room/panel/canvas': {
        if (intent.canvasEvent) canvas.show(intent.canvasEvent, intent.fillCanvas);
        else if (canvasEventId)
          loadCanvas(canvasEventId, {
            ...intent,
            params: { ...target.params, eventId: canvasEventId },
          });
        return;
      }
      case 'room/panel/workflow': {
        if (run)
          request(
            'workflow',
            () => openWorkflowRunPanel(store, roomId, run, threadId ?? null, 'already-arbitrated'),
            'presentation'
          );
        return;
      }
      default: {
        if (panel?.show) request(panel.id, () => panel.show?.('presentation'), 'presentation');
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
  const queued = useAtomValue(pendingRoomDestinationAtom);
  const pending =
    queued?.roomId === roomId &&
    'destination' in queued &&
    queued.visitId === visitId &&
    queued.threadId === routedThreadId
      ? queued
      : undefined;
  const target = pending?.destination;
  const needsMembers =
    pending &&
    ((needsAgent(pending.destination.id) && !hasMindroomAgents) ||
      (pending.destination.id === 'room/panel/computer' &&
        computer.canDiscoverAgents &&
        !findComputer(pending.destination, pending.request)));
  const membersSettled = useMemberListSettled(needsMembers ? room : null);
  const waiting =
    !membersSettled ||
    (target?.id === 'room/panel/computer' && computer.pending) ||
    (target?.id === 'room/panel/canvas' &&
      !target.params.eventId &&
      canvas.enabled &&
      !canvas.inCall &&
      canvas.pending);
  useEffect(() => {
    if (!routeReady || !pending || store.get(pendingRoomDestinationAtom) !== pending) return;
    const { request, destination } = pending;
    const agentOutOfScope =
      request.initiator === 'agent' &&
      (request.source?.roomId !== pending.roomId ||
        request.source.threadId !== threadId ||
        room.getMember(request.senderAgentUserId)?.membership !== 'join' ||
        !isTrustedMindroomAgent(request.senderAgentUserId, ownUserId, room));
    const denial = agentOutOfScope
      ? 'agentScope'
      : pending.threadId !== threadId
        ? 'roomUnavailable'
        : (destinations.evaluate(request) ?? handlers.current.evaluate(destination, request));
    if (denial === 'unavailable' && waiting) return;
    store.set(pendingRoomDestinationAtom, undefined);
    if (denial) store.set(destinationNoticeAtom, denial);
    else handlers.current.open(destination, request);
  }, [destinations, handlers, pending, room, ownUserId, routeReady, store, threadId, waiting]);
  const openCanvas = useCallback(
    (id: string) => loadCanvas(id, { localCanvasId: id }),
    [loadCanvas]
  );
  return {
    dialog,
    openCanvas,
    evaluateDestination: (request: DestinationRequest) =>
      destinations.evaluate(request, { roomId, threadId, controlling, controlledAgent, evaluate }),
  };
}
