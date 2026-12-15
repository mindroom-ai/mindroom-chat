import { useLayoutEffect, useRef } from 'react';
import { useStore } from 'jotai';
import { desktopBridge } from '../../lib/nativeShell';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { useSelectedRoom } from '../../navigation/useSelectedRoom';
import { mindroomTransport } from '../../computer/mindroomTransport';
import { useMindroomDeploymentRoute } from '../../computer/useMindroomDeploymentRoute';
import { useCallViewFloats } from '../window/callWindowState';
import { awaitTranscript } from './confirmedTranscript';
import { attachMeetingCapture } from './meetingCaptureState';
import { createMeetingController } from './meetingController';
import { openTranscriptPanel } from './transcriptPanel';

/** Desktop-only, mounted by the signed-in shell and independent of its currently shown route. */
export default function MeetingCaptureOwner() {
  const client = useMatrixClient();
  const host = desktopBridge()?.meetingCapture;
  const deployment = useMindroomDeploymentRoute(client);
  const navigation = useRoomNavigate();
  const selectedRoom = useSelectedRoom();
  const floats = useCallViewFloats();
  const store = useStore();
  const current = useRef({ navigation, selectedRoom, floats });
  useLayoutEffect(() => {
    current.current = { navigation, selectedRoom, floats };
  }, [navigation, selectedRoom, floats]);
  useLayoutEffect(() => {
    if (!host || !deployment) return undefined;
    const { origin, authorize } = deployment;
    const transport = mindroomTransport(client, { directOrigin: origin });
    return attachMeetingCapture(client, () =>
      createMeetingController({
        host,
        http: {
          request: (path, init) => transport.request(path, init, authorize),
          send: (path, init) => transport.send(path, init, authorize),
        },
        eligible: (roomId) => {
          const room = client.getRoom(roomId);
          return (
            authorize() &&
            !!room &&
            room.getMyMembership() === 'join' &&
            !room.isSpaceRoom() &&
            !room.hasEncryptionStateEvent()
          );
        },
        roomName: (roomId) => client.getRoom(roomId)?.name,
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
      })
    );
  }, [client, deployment, host, store]);
  return null;
}
