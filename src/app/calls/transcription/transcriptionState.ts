import { atom, useAtomValue } from 'jotai';
import type { LiveCall, TranscriptCall, TranscriptLine } from './api';

/**
 * How this device's call is transcribed: `joining` until MindRoom first answers (a room call's
 * transcriber only), `transcribing`, or `unavailable` while MindRoom cannot be reached or fails
 * (the call goes on).
 */
export type TranscriptionStatus = 'joining' | 'transcribing' | 'unavailable';

export type CallTranscription = { roomId: string; status: TranscriptionStatus };

/**
 * The transcription of the call this device is in: a room call's as its transcriber has it, an
 * agent call's as its reader reads it (`AgentCallTranscript`). None without a call, and in a room
 * MindRoom does not transcribe.
 */
export const callTranscriptionAtom = atom<CallTranscription | undefined>(undefined);

/**
 * Pause (true) or resume (false) as last pressed on this device, until MindRoom answered every
 * request: the controls follow it at once, and this device's capture stays paused meanwhile.
 */
export const pauseRequestAtom = atom<boolean | undefined>(undefined);

/** The live call of a room, as MindRoom's answers and reads of it tell it. */
export type LiveTranscript = LiveCall & { roomId: string };

/**
 * What changes a room's live call: a read of it, which brings the lines after the last one read,
 * the call MindRoom answered Pause with, or the line it answered an upload with.
 */
export type LiveUpdate =
  | { type: 'live'; live: LiveCall }
  | { type: 'call'; call: TranscriptCall }
  | { type: 'line'; line: TranscriptLine };

export const liveTranscriptAtom = atom<LiveTranscript | undefined>(undefined);

const windowTranscriptRoomAtom = atom((get) => {
  const transcription = get(callTranscriptionAtom);
  if (transcription?.status === 'transcribing') return transcription.roomId;
  if (transcription?.status !== 'unavailable') return undefined;
  const live = get(liveTranscriptAtom);
  return live?.roomId === transcription.roomId && live.call?.id && live.call.source !== 'external'
    ? live.roomId
    : undefined;
});

export const useCanShowCallTranscript = (roomId: string) =>
  useAtomValue(windowTranscriptRoomAtom) === roomId;

/**
 * `added` among `lines` in the order they were said, each in place of an earlier copy of it, and
 * after the lines said at the same time; one sort for the whole batch.
 */
const withLines = (lines: TranscriptLine[], added: TranscriptLine[]): TranscriptLine[] => {
  if (added.length === 0) return lines;
  const ids = new Set(added.map(({ id }) => id));
  return [...lines.filter(({ id }) => !ids.has(id)), ...added]
    .map((line) => ({ line, said: Date.parse(line.saidAt) }))
    .sort((a, b) => a.said - b.said)
    .map(({ line }) => line);
};

/** The room's live call after one update. */
export const applyLiveUpdate = (
  live: LiveTranscript | undefined,
  roomId: string,
  update: LiveUpdate
): LiveTranscript | undefined => {
  const current = live?.roomId === roomId ? live : undefined;
  switch (update.type) {
    case 'live': {
      // Lines of the same call add to those already here; another call (or none) starts over.
      const same = current?.call && current.call.id === update.live.call?.id ? current : undefined;
      return {
        roomId,
        call: update.live.call,
        lines: withLines(same?.lines ?? [], update.live.lines),
        names: { ...same?.names, ...update.live.names },
      };
    }
    case 'call':
      if (current?.call?.id === update.call.id) return { ...current, call: update.call };
      // A new call starts without lines.
      return { roomId, call: update.call, lines: [], names: current?.names ?? {} };
    case 'line':
      if (!current?.call || current.call.id !== update.line.callId) return live;
      return { ...current, lines: withLines(current.lines, [update.line]) };
  }
};

/** Who paused the room's live call, as MindRoom last said; null while it is not paused. */
export const pausedByIn = (live: LiveTranscript | undefined, roomId: string): string | null =>
  (live?.roomId === roomId && live.call?.pausedBy) || null;
