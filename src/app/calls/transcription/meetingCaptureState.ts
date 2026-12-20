import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import type { MeetingCaptureErrorCode, MeetingCaptureStatus } from '../../lib/meetingCaptureTypes';
import { useOptionalMatrixClient } from '../../matrix/hooks/useMatrixClient';
import type { createMeetingController } from './meetingController';

export type Destination = { id: string; label: string; personal: boolean };
export type CaptureProblem =
  | MeetingCaptureErrorCode
  | 'destinationsUnavailable'
  | 'destinationChanged'
  | 'backendOff'
  | 'roomBusy'
  | 'callFailed'
  | 'hostFailed'
  | 'deliveryUnconfirmed';
export type CaptureView = {
  status?: Omit<MeetingCaptureStatus, 'activeSession'>;
  roomId?: string;
  recording?: {
    appName: string;
    paused: boolean;
    destination: Destination;
    phase: 'checking' | 'starting' | 'live' | 'paused';
  };
  pending: boolean; // Explicit start, not background watcher verification.
  prompting?: boolean;
  stopping?: boolean;
  issue?: CaptureProblem;
  result?: { destination: Destination; eventId: string };
  finishing: boolean;
  gap: boolean;
};
// Presentation-only state. The desktop SDK continues to observe the capture, not the strip.
export type RoomCaptureView = CaptureView & {
  progress?: { stage: 'stopping' | 'sending' | 'preparing'; since: number };
  empty?: true;
  dismissed?: true;
};

export type MeetingWatcherOptions = {
  enabled: boolean;
  roomIds: readonly string[];
  preferred: string | null;
  ignored: readonly string[];
};

export type LocalWatcherStatus = {
  phase: 'off' | 'noRoom' | 'checking' | 'ready' | 'unavailable';
  roomId: string | null;
  destination?: Destination;
  reason?: 'roomMissing' | 'encrypted' | 'notJoined' | 'verificationFailed' | 'unsupported';
};

type Owner = ReturnType<typeof createMeetingController>;
export type MeetingCaptureControls = Pick<Owner, 'start' | 'control' | 'permission' | 'open'>;
type Account = { client: MatrixClient; owner: Owner; controls: MeetingCaptureControls };
let account: Account | undefined;
let release = Promise.resolve();
const observers = new Set<() => void>();
const subscribe = (notify: () => void) => {
  observers.add(notify);
  return () => {
    observers.delete(notify);
  };
};
const publish = () => observers.forEach((notify) => notify());
const empty = () => undefined;

/** The signed-in shell alone owns the bridge. Wait for its previous owner to release it. */
export const attachMeetingCapture = (client: MatrixClient, create: () => Owner) => {
  let cancelled = false;
  let owned: Account | undefined;
  void release.then(() => {
    if (cancelled || account) return;
    const owner = create();
    const { start, control, permission, open } = owner;
    owned = { client, owner, controls: { start, control, permission, open } };
    account = owned;
    publish();
  });
  return () => {
    cancelled = true;
    if (!owned || account !== owned) return;
    account = undefined;
    release = owned.owner.dispose();
    publish();
  };
};

const useAccount = () => {
  const client = useOptionalMatrixClient();
  return useSyncExternalStore(
    subscribe,
    () => (account?.client === client ? account : undefined),
    empty
  );
};

/** Chat's room strip uses the pin for placement, independent of recovery eligibility. */
export const useRoomMeetingCapture = () => {
  const current = useAccount();
  const state = useSyncExternalStore(
    current?.owner.subscribe ?? subscribe,
    current?.owner.get ?? empty,
    empty
  );
  const canRecover =
    state?.issue === 'deliveryUnconfirmed' &&
    !!state.roomId &&
    !!current?.owner.eligible(state.roomId);
  return {
    state,
    controller: current?.controls,
    dismiss: current?.owner.dismiss,
    openResult: current?.owner.openResult,
    canRecover,
  };
};

/** Observes already-owned capture; never starts native detection or subscribes to native audio. */
export const useMeetingCapture = () => {
  const { state, controller, canRecover } = useRoomMeetingCapture();
  const publicState: CaptureView | undefined = useMemo(() => {
    if (!state) return undefined;
    const { progress: _progress, empty: _empty, dismissed: _dismissed, ...capture } = state;
    return capture.issue === 'deliveryUnconfirmed' && !canRecover
      ? { ...capture, roomId: undefined }
      : capture;
  }, [state, canRecover]);
  return { state: publicState, controller };
};

/** Register one optional provider of room hints. Chat checks them with the core service. */
export const useMeetingWatcher = (options?: MeetingWatcherOptions) => {
  const owner = useAccount()?.owner;
  useEffect(() => {
    if (!owner) return undefined;
    owner.setWatcher(options);
    return () => owner.setWatcher();
  }, [options, owner]);
};

/** Settings reads the local choice, not the SDK's combined native watcher flag. */
export const useLocalMeetingWatcherStatus = () => {
  const owner = useAccount()?.owner;
  return useSyncExternalStore(
    owner?.subscribe ?? subscribe,
    owner?.getLocalWatcherStatus ?? empty,
    empty
  );
};

export const recheckLocalWatcher = (client: MatrixClient) => {
  if (account?.client === client) account.owner.recheckLocalWatcher();
};
