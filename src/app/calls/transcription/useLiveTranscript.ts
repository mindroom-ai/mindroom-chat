import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useAtomValue } from 'jotai';
import type { Room } from 'matrix-js-sdk';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { assertDispatchAuthorized } from '../../lib/mindroomHttp';
import { mindroomTransport, type MindroomTransport } from '../../computer/mindroomTransport';
import { useMindroomDeploymentRoute } from '../../computer/useMindroomDeploymentRoute';
import { useRoomMindroomServer } from '../../computer/useRoomMindroomServer';
import { useActiveCall } from '../callStore';
import { isNotTranscribed, TranscriptionClient, type LiveCall } from './api';
import { pollLiveCall } from './liveCallPoll';
import {
  applyLiveUpdate,
  callTranscriptionAtom,
  liveTranscriptAtom,
  type LiveTranscript,
} from './transcriptionState';

/**
 * `loading` until MindRoom first tells the room's live call; `live`; `unavailable` while MindRoom
 * cannot be reached (what it said last stays); `not-transcribed` in a room MindRoom does not
 * transcribe.
 */
export type LiveTranscriptState = 'loading' | 'live' | 'unavailable' | 'not-transcribed';

export type LiveTranscriptView = {
  state: LiveTranscriptState;
  live?: LiveTranscript;
  /** It is the call this device is in, as this device's transcriber or reader has it. */
  ownCall: boolean;
  /** This device knows the room's MindRoom server, so it can read the live call. */
  serverKnown: boolean;
};

type ReadView = Pick<LiveTranscriptView, 'state' | 'live'> & {
  proof?: { read: LastRead; signal: AbortSignal };
};
type LiveReader = Pick<TranscriptionClient, 'live'>;

/** The server and room reads come from, and the last line they read there. */
type LastRead = { client: LiveReader; roomId: string; lineId?: string };

const matchesExternalCall = ({ call }: LiveCall, roomId: string, id: string) =>
  call?.id === id && call.roomId === roomId && call.source === 'external' && call.endedAt === null;

/**
 * One client per account and server, so rows, panels and remounts share it, and reads on the
 * server they left go on after its last line when it comes back.
 */
const clients = new WeakMap<MindroomTransport, TranscriptionClient>();

const sharedClient = (sessions: MindroomTransport) => {
  const client = clients.get(sessions) ?? new TranscriptionClient(sessions);
  clients.set(sessions, client);
  return client;
};

const onVisibilityChange = (onChange: () => void) => {
  document.addEventListener('visibilitychange', onChange);
  return () => document.removeEventListener('visibilitychange', onChange);
};

/** Whether the page shows: a hidden tab reads nothing. */
const usePageShown = () =>
  useSyncExternalStore(onVisibilityChange, () => document.visibilityState !== 'hidden');

/**
 * The room's live call, read every `everyMs` while `wanted` and the page shows, and at once when
 * it shows again.
 */
const useLiveCallReads = (
  room: Room,
  everyMs: number,
  wanted: boolean,
  externalCallId?: string
): Omit<LiveTranscriptView, 'ownCall'> => {
  const mx = useMatrixClient();
  const reading = usePageShown() && wanted;
  const { roomId } = room;
  const deployment = useMindroomDeploymentRoute(externalCallId === undefined ? undefined : mx);
  const { transport } = useRoomMindroomServer(mx, roomId, true, {
    allowDeploymentFallback: externalCallId === undefined,
  });
  const client = useMemo<LiveReader | undefined>(() => {
    const roomClient = transport ? sharedClient(transport) : undefined;
    if (!deployment || externalCallId === undefined) return roomClient;
    const { origin, authorize } = deployment;
    const direct = mindroomTransport(mx, { directOrigin: origin });
    const deploymentClient = new TranscriptionClient({
      send: (path, init) => direct.send(path, init, authorize),
      withResponse: (path, init, consume) => direct.withResponse(path, init, consume, authorize),
      sendNow: (path, init) => (authorize() ? direct.sendNow(path, init) : Promise.resolve()),
    });
    const fallback = transport === direct ? undefined : roomClient;
    return {
      async live(...args) {
        const [, , signal] = args;
        let outage: { error: unknown } | undefined;
        try {
          const live = await deploymentClient.live(...args);
          signal?.throwIfAborted();
          assertDispatchAuthorized(authorize);
          if (!fallback || matchesExternalCall(live, roomId, externalCallId)) return live;
        } catch (error) {
          signal?.throwIfAborted();
          if (!fallback) throw error;
          if (!isNotTranscribed(error)) outage = { error };
        }
        // No matching call on the room route cannot settle a deployment outage.
        const live = await fallback.live(...args).catch((error: unknown) => {
          if (outage && isNotTranscribed(error)) throw outage.error;
          throw error;
        });
        if (outage && !matchesExternalCall(live, roomId, externalCallId)) throw outage.error;
        return live;
      },
    };
  }, [deployment, externalCallId, mx, roomId, transport]);
  const [view, setView] = useState<ReadView>({ state: 'loading' });
  const lastRead = useRef<LastRead>(undefined);
  useEffect(() => {
    if (!client || !reading) return undefined;
    // What was read of the room on this server stays while reading pauses, and reads that start
    // again go on after its last line; another room's or server's goes.
    const last = lastRead.current;
    const read: LastRead =
      last?.client === client && last.roomId === roomId ? last : { client, roomId };
    lastRead.current = read;
    setView((shown) =>
      read === last && shown.live?.roomId === roomId ? shown : { state: 'loading' }
    );
    const stop = new AbortController();
    const proof = { read, signal: stop.signal };
    void pollLiveCall(
      client,
      roomId,
      everyMs,
      stop.signal,
      (live) => {
        if (externalCallId !== undefined && !matchesExternalCall(live, roomId, externalCallId)) {
          // The room can move on to another call while this row is still selected.
          read.lineId = undefined;
          setView({ state: 'live', proof });
          return false;
        }
        read.lineId = live.lines.at(-1)?.id ?? read.lineId;
        setView((shown) => ({
          state: 'live',
          proof,
          live: applyLiveUpdate(shown.live, roomId, { type: 'live', live }),
        }));
        return undefined;
      },
      () => setView((shown) => ({ ...shown, state: 'unavailable', proof })),
      read.lineId
    ).then((outcome) => {
      if (outcome !== 'not-transcribed' || stop.signal.aborted) return;
      read.lineId = undefined;
      setView({ state: 'not-transcribed', proof });
    });
    return () => stop.abort();
  }, [client, everyMs, externalCallId, reading, roomId]);
  if (!client) return { state: 'not-transcribed', serverKnown: false };
  const { state, live, proof } = view;
  if (
    proof?.read.client !== client ||
    proof.read.roomId !== roomId ||
    (externalCallId !== undefined && state === 'live' && (!reading || proof.signal.aborted))
  ) {
    return { state: 'loading', serverKnown: true };
  }
  return { state, live, serverKnown: true };
};

/**
 * The room's live call: this device's own call as its transcriber (or, with an agent, its reader)
 * reads it, or else one read here every `everyMs` while `reading`. A selected external call is
 * read from the deployment first, then the room's route on a miss, never from this device's call.
 */
export const useLiveTranscript = (
  room: Room,
  everyMs: number,
  { reading = true, externalCallId }: { reading?: boolean; externalCallId?: string } = {}
): LiveTranscriptView => {
  const active = useActiveCall();
  const transcription = useAtomValue(callTranscriptionAtom);
  const shared = useAtomValue(liveTranscriptAtom);
  const { roomId } = room;
  const ownStatus =
    externalCallId === undefined &&
    active?.call.room.roomId === roomId &&
    transcription?.roomId === roomId
      ? transcription.status
      : undefined;
  const read = useLiveCallReads(room, everyMs, reading && !ownStatus, externalCallId);

  if (ownStatus) {
    const live = shared?.roomId === roomId ? shared : undefined;
    if (ownStatus === 'unavailable') {
      return { state: 'unavailable', live, ownCall: true, serverKnown: true };
    }
    return { state: live ? 'live' : 'loading', live, ownCall: true, serverKnown: true };
  }
  return { ...read, ownCall: false };
};
