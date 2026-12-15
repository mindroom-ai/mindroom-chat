import { useLayoutEffect, useRef } from 'react';
import { useStore } from 'jotai';
import { desktopBridge } from '../../lib/nativeShell';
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
  const navigation = useRoomNavigate();
  const selectedRoom = useSelectedRoom();
  const floats = useCallViewFloats();
  const store = useStore();
  const current = useRef({ navigation, selectedRoom, floats, deployment });
  useLayoutEffect(() => {
    current.current = { navigation, selectedRoom, floats, deployment };
  }, [navigation, selectedRoom, floats, deployment]);
  useLayoutEffect(() => {
    if (!host) return undefined;
    const accountStillActive = meetingAccountAuthority(client);
    return attachMeetingCapture(client, () =>
      createMeetingController({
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
  }, [client, host, store]);
  return null;
}
