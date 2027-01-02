import { useEffect } from 'react';
import { Text } from 'folds';
import { Surface } from '../ui/glass/GlassPrimitives';
import { KitButton } from '../ui/kit/Button';
import { App as NativeApp } from '@capacitor/app';
import { useStore } from 'jotai';
import { KnownMembership, type MatrixClient } from 'matrix-js-sdk';
import { forgetCallResume } from '../lib/callResumeStorage';
import { isLeavingForTabHandoff } from '../../boot/inviteFragment';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { mainContentFocusTarget } from '../ui/page/mainContentFocus';
import { startAgentCall } from './agent/agentCaller';
import {
  activeCallAtom,
  dropActiveCall,
  isLiveCallPhase,
  leaveCallNow,
  useActiveCall,
  useCallActions,
  useCallState,
} from './callStore';
import {
  rememberCallForResume,
  takeCallResume,
  whenServerSynced,
  withdrawLeftoverMemberships,
  withdrawOwnMemberships,
  type CallResumeRecord,
} from './callResume';
import { AgentCallFailureNotice } from './agent/AgentCallFailureNotice';
import { IncomingCalls } from './IncomingCalls';
import { AgentCallTranscript } from './transcription/AgentCallTranscript';
import { CallTranscription } from './transcription/CallTranscription';
import * as css from './IncomingCalls.css';
import { useVisualShareStatus } from './useVisualShareStatus';
import * as panelCss from './CallPanel.css';
import { CallWindowHost } from './window/CallWindowHost';
import {
  isAndroidCallServiceAvailable,
  startAndroidCallService,
  stopAndroidCallService,
} from '../native/androidCallService';

/**
 * Ends the call with the signed-in session: when the account signs out or switches (the shell
 * unmounts), and as far as the browser allows when the page goes away, so the membership others
 * see does not outlive the tab until it expires. A page that goes away remembers the call, so a
 * reload takes it up again; a page kept in the back/forward cache ends it for good.
 */
function CallLifetime() {
  const mx = useMatrixClient();
  const store = useStore();
  useEffect(() => {
    const pageHide = (event: PageTransitionEvent) => {
      const active = store.get(activeCallAtom);
      if (!active) return;
      if (event.persisted) {
        // The back/forward cache keeps the page but not the call: Back must find no call (not a
        // dead one that answers every new call `busy`), and no reload may take it up again.
        dropActiveCall(store);
        return;
      }
      if (!isLeavingForTabHandoff()) rememberCallForResume(mx, active);
      leaveCallNow(active);
    };
    // A page back from the cache starts without a call, whatever a page before it remembered.
    const pageShow = (event: PageTransitionEvent) => {
      if (event.persisted) forgetCallResume();
    };
    window.addEventListener('pagehide', pageHide);
    window.addEventListener('pageshow', pageShow);
    // The call itself, with the rest of the account's call state, goes with the account's screens
    // (`shell/accountState.ts`), whose list runs before this cleanup.
    return () => {
      window.removeEventListener('pagehide', pageHide);
      window.removeEventListener('pageshow', pageShow);
    };
  }, [mx, store]);
  return null;
}

/** Joins the remembered call again, in the room it ran in or with the agent it called. */
const resumeCall = async (
  mx: MatrixClient,
  startCall: ReturnType<typeof useCallActions>['startCall'],
  record: CallResumeRecord
): Promise<void> => {
  const room = mx.getRoom(record.roomId);
  if (room?.getMyMembership() !== KnownMembership.Join) return;
  const { microphone, devices } = record;
  if (record.kind === 'agent') {
    if (!record.agentUserId || !record.origin) return;
    await startAgentCall(mx, startCall, {
      room,
      agentUserId: record.agentUserId,
      origin: record.origin,
      microphone,
      devices,
    });
    return;
  }
  await startCall({ room, kind: 'room', microphone, video: record.camera, devices });
};

/**
 * Once the first sync from the server is in: takes up the call this tab was in before a reload,
 * and withdraws the memberships this device left in other calls.
 */
function CallResume() {
  const mx = useMatrixClient();
  const store = useStore();
  const { startCall } = useCallActions(mx);

  useEffect(() => {
    // The shell can mount again before the first sync, or the account sign out or switch; the
    // run that gets past the sync takes the record, so a cancelled one leaves it to the next.
    let cancelled = false;
    let superseded = false;
    let supersededRoomId: string | undefined;
    const supersedeWithActiveCall = () => {
      if (superseded || !store.get(activeCallAtom)) return;
      superseded = true;
      // Drop resume intent but keep the room out of the initial membership sweep.
      supersededRoomId = takeCallResume(mx)?.roomId;
    };
    const unsubscribe = store.sub(activeCallAtom, supersedeWithActiveCall);
    supersedeWithActiveCall();
    const liveCall = () => {
      const call = store.get(activeCallAtom)?.call;
      // A pending leave keeps its live phase and still owns the membership withdrawal.
      return call && isLiveCallPhase(call.getState().phase) ? call : undefined;
    };
    const ownedRoomId = () => {
      const call = liveCall();
      return call?.ownsMembership ? call.room.roomId : undefined;
    };
    void (async () => {
      await whenServerSynced(mx);
      if (cancelled) return;
      // If no call superseded it, a shell that went away before sync leaves the record to the next.
      const record = superseded ? undefined : takeCallResume(mx);
      const rememberedRoomId = record?.roomId ?? supersededRoomId;
      await withdrawLeftoverMemberships(mx, ownedRoomId, rememberedRoomId);
      // Each step waits; an account that signed out or switched meanwhile gets nothing more.
      if (cancelled || rememberedRoomId === undefined) return;
      // A newer call wins even if it already ended while the leftover memberships went away.
      if (record && !superseded) await resumeCall(mx, startCall, record).catch(() => undefined);
      if (cancelled) return;
      // A manual join in the remembered room handles its leftover before announcing itself.
      if (liveCall()?.room.roomId === rememberedRoomId) return;
      // A call that could not be taken up again leaves no membership behind either.
      const room = mx.getRoom(rememberedRoomId);
      if (room) await withdrawOwnMemberships(mx, [room]);
    })();
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [mx, startCall, store]);
  return null;
}

function AndroidCallServiceSync() {
  const mx = useMatrixClient();
  const active = useActiveCall();
  const call = active?.call;
  const originRoomId = active?.origin?.roomId;

  useEffect(() => {
    if (!call) return undefined;
    let disposed = false;
    let lastStartAccepted = false;
    let stopNeeded = false;
    let starting = false;
    let queuedRetry: 'retry' | 'force' | undefined;
    let lastAttemptKey = '';

    const getRoomName = () =>
      (originRoomId ? mx.getRoom(originRoomId)?.name : undefined) || call.room.name || undefined;

    const stopService = () => {
      if (!stopNeeded && !starting) return;
      // Android dispatches bridge calls in order, so stop need not wait for the start reply.
      starting = false;
      stopNeeded = false;
      void stopAndroidCallService();
    };

    const sync = (force = false) => {
      if (disposed) return;
      const state = call.getState();
      // Leave starts before the phase changes, including when the page goes away.
      if (call.stopped || !isLiveCallPhase(state.phase)) {
        stopService();
        return;
      }
      const attemptKey = `${state.phase}:${state.microphone ? 1 : 0}:${state.microphoneTrack ? 1 : 0}`;
      if (!force && attemptKey === lastAttemptKey) return;
      if (starting) {
        queuedRetry = force ? 'force' : (queuedRetry ?? 'retry');
        return;
      }
      // The bridge acknowledges submission, not promotion, so reassert start on foreground.
      if (!force && lastStartAccepted) return;
      starting = true;
      queuedRetry = undefined;
      lastAttemptKey = attemptKey;
      void startAndroidCallService(getRoomName()).then((started) => {
        if (!starting) return; // Teardown already handled this submission.
        starting = false;
        // A rejected refresh does not stop a previously accepted service.
        stopNeeded ||= started;
        if (call.stopped) return;
        lastStartAccepted = started;
        if (queuedRetry === 'force' || (!started && queuedRetry === 'retry')) sync(true);
      });
    };

    sync(true);
    const unsubscribe = call.subscribe(() => sync(false));
    const appStateHandle = NativeApp.addListener('appStateChange', ({ isActive }) => {
      if (isActive) sync(true);
    });

    return () => {
      disposed = true;
      unsubscribe();
      appStateHandle.then((listener) => listener.remove()).catch(() => undefined);
      stopService();
    };
  }, [call, mx, originRoomId]);

  return null;
}

/**
 * On native Android, holds a microphone foreground service while a call is live so WebRTC audio
 * stays alive when the user switches apps or locks the screen.
 */
export function AndroidCallServiceFeature() {
  if (!isAndroidCallServiceAvailable()) return null;
  return <AndroidCallServiceSync />;
}

function AgentVisualShareNotice() {
  const active = useActiveCall();
  const call = active?.kind === 'agent' ? active.call : undefined;
  const status = useVisualShareStatus(useCallState(call));
  if (!call || !status) return null;
  return (
    <Surface className={panelCss.VisualShareNotice}>
      <Text size="T300" role="status">
        {status.text}
      </Text>
      <KitButton
        tone="warning"
        size="sm"
        onClick={() => {
          call.stopAgentVisualShare();
          const tab = document.querySelector<HTMLElement>('[data-call-tab]');
          (tab ?? mainContentFocusTarget(document))?.focus();
        }}
      >
        {status.stopLabel}
      </KitButton>
    </Surface>
  );
}

/**
 * Account-wide call features: incoming rings, why an agent call did not start, resuming after a
 * reload, the call's lifetime, transcribing this device's speech in it (reading an agent call's
 * transcript), and the floating call window.
 */
export function CallFeatures() {
  return (
    <>
      <CallLifetime />
      <AndroidCallServiceFeature />
      <CallResume />
      <CallTranscription />
      <AgentCallTranscript />
      {/* Beside the rings, not inside their fixed corner: the window places itself in the viewport. */}
      <CallWindowHost />
      <div className={css.Host}>
        <IncomingCalls />
        <AgentCallFailureNotice />
        <AgentVisualShareNotice />
      </div>
    </>
  );
}
