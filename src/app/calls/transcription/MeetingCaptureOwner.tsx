import { useLayoutEffect, useRef } from 'react';
import { useAtomValue, useStore } from 'jotai';
import {
  ClientEvent,
  EventType,
  RoomEvent,
  RoomMemberEvent,
  RoomStateEvent,
  SyncState,
  type RoomMember,
  type Room,
  type MatrixEvent,
  type RoomState,
} from 'matrix-js-sdk';
import { useOptionalClientConfig } from '../../config/useClientConfig';
import { MINDROOM_SERVER_EVENT } from '../../computer/agentServer';
import { matchesEnum } from '../../lib/matchesEnum';
import { desktopBridge } from '../../lib/nativeShell';
import { isMindroomAgentUserIdForViewer } from '../../matrix/protocol/agentIdentity';
import { createSessionId } from '../../matrix/session/sessions';
import { getMeetingDetectionAtom } from '../../preferences/meetingDetection';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { useSelectedRoom } from '../../navigation/useSelectedRoom';
import { useMindroomDeploymentRoute } from '../../computer/useMindroomDeploymentRoute';
import { useCallViewFloats } from '../window/callWindowState';
import { awaitTranscript } from './confirmedTranscript';
import { attachMeetingCapture } from './meetingCaptureState';
import {
  meetingAccountAuthority,
  meetingRoomEligible,
  resolveMeetingDispatch,
} from './meetingCaptureRoute';
import { createMeetingController } from './meetingController';
import { openTranscriptPanel } from './transcriptPanel';

/** Desktop-only, mounted by the signed-in shell and independent of its currently shown route. */
export default function MeetingCaptureOwner() {
  const client = useMatrixClient();
  const host = desktopBridge()?.meetingCapture;
  const deployment = useMindroomDeploymentRoute(client);
  const config = useOptionalClientConfig();
  const userId = client.getUserId();
  const pref = useAtomValue(
    getMeetingDetectionAtom(userId ? createSessionId(client.getHomeserverUrl(), userId) : '')
  );
  const navigation = useRoomNavigate();
  const selectedRoom = useSelectedRoom();
  const floats = useCallViewFloats();
  const store = useStore();
  const current = useRef({ navigation, selectedRoom, floats, deployment, config, pref });
  const attached = useRef<{
    client: typeof client;
    controller: ReturnType<typeof createMeetingController>;
  }>(undefined);
  useLayoutEffect(() => {
    const routeChanged =
      current.current.deployment !== deployment || current.current.config !== config;
    current.current = { navigation, selectedRoom, floats, deployment, config, pref };
    if (attached.current?.client !== client) return;
    const { controller } = attached.current;
    controller.setLocalWatcher(pref);
    if (routeChanged) controller.recheckWatchedRooms();
  }, [client, navigation, selectedRoom, floats, deployment, config, pref]);
  useLayoutEffect(() => {
    if (!host) return undefined;
    const accountStillActive = meetingAccountAuthority(client);
    return attachMeetingCapture(client, () => {
      const controller = createMeetingController({
        host,
        resolveDispatch: (roomId, signal, explicit) =>
          resolveMeetingDispatch(
            client,
            roomId,
            signal,
            current.current.deployment,
            explicit,
            accountStillActive
          ),
        eligible: (roomId) => accountStillActive() && meetingRoomEligible(client.getRoom(roomId)),
        roomName: (roomId) => client.getRoom(roomId)?.name,
        roomProblem: (roomId) => {
          const room = client.getRoom(roomId);
          if (!room) return 'roomMissing';
          if (room.getMyMembership() !== 'join') return 'notJoined';
          return room.hasEncryptionStateEvent() ? 'encrypted' : undefined;
        },
        open: (roomId, threadId) => {
          const nav = current.current.navigation;
          if (threadId) nav.navigateRoomThread(roomId, threadId);
          else nav.navigateRoom(roomId);
        },
        showLive: (roomId, callId) => {
          if (current.current.selectedRoom === roomId)
            openTranscriptPanel(store, roomId, current.current.floats, callId);
        },
        confirmDelivery: (roomId, receipt, signal) =>
          awaitTranscript(client, roomId, receipt, signal),
      });
      attached.current = { client, controller };
      controller.setLocalWatcher(current.current.pref);
      const roomChanged = (room?: Room) => {
        if (room) queueMicrotask(() => controller.recheckRoom(room.roomId));
      };
      const stateChanged = (event: MatrixEvent, state: RoomState) => {
        const type = event.getType();
        if (
          type === MINDROOM_SERVER_EVENT ||
          (matchesEnum(type, EventType.RoomEncryption) && event.getStateKey() === '')
        )
          controller.recheckRoom(state.roomId);
      };
      const membership = (_event: MatrixEvent, member: RoomMember) => {
        if (isMindroomAgentUserIdForViewer(member.userId, userId))
          queueMicrotask(() => controller.recheckRoom(member.roomId));
      };
      const sync = (state: SyncState) => {
        if (state === SyncState.Prepared) controller.recheckWatchedRooms();
      };
      client.on(ClientEvent.Room, roomChanged);
      client.on(ClientEvent.Sync, sync);
      client.on(RoomMemberEvent.Membership, membership);
      client.on(RoomEvent.MyMembership, roomChanged);
      client.on(RoomStateEvent.Events, stateChanged);
      client.on(ClientEvent.DeleteRoom, controller.recheckRoom);
      client.on(RoomEvent.TimelineReset, roomChanged);
      return {
        ...controller,
        dispose: () => {
          attached.current = undefined;
          client.off(ClientEvent.Room, roomChanged);
          client.off(ClientEvent.Sync, sync);
          client.off(RoomMemberEvent.Membership, membership);
          client.off(RoomEvent.MyMembership, roomChanged);
          client.off(RoomStateEvent.Events, stateChanged);
          client.off(ClientEvent.DeleteRoom, controller.recheckRoom);
          client.off(RoomEvent.TimelineReset, roomChanged);
          return controller.dispose();
        },
      };
    });
  }, [client, host, store, userId]);
  return null;
}
