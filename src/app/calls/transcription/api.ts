import { MindroomServerError } from '../../lib/mindroomRequestError';
import {
  responseTargetKeys,
  readMindroomJson,
  readMindroomRefusal,
  readMindroomResponse,
  type MindroomFetch,
  type MindroomRequestInit,
} from '../../lib/mindroomHttp';
import { isRemoteSpeakerNumber } from '../../lib/remoteSpeaker';
import type { SpeechStretch } from './speechCapture';

const API_PATH = '/api/call-transcripts/v1';

/** A call as MindRoom keeps it: who is in it, and who paused it. */
export type TranscriptCall = {
  id: string;
  source?: 'external';
  appName?: string | null;
  roomId: string;
  /** The room's "Call started" row, once posted. */
  rowEventId: string | null;
  startedAt: string;
  /** Null while the call is live. */
  endedAt: string | null;
  /** User IDs whose apps are in the call now. */
  members: string[];
  /** Who paused transcription; null while it is not paused. */
  pausedBy: string | null;
};

/** One line of the live transcript: what someone said, or a gap. */
type TranscriptLineFields = {
  id: string;
  callId: string;
  userId: string;
  /** Remote app audio uses the recorder's `userId`, not an inferred identity. */
  speaker?: 'others';
  saidAt: string;
  seconds: number;
} & ({ kind: 'speech'; text: string } | { kind: 'gap'; reason: 'paused' | 'not-transcribed' });

export type TranscriptLine = TranscriptLineFields & { remoteSpeaker?: number };
type WireTranscriptLine = TranscriptLineFields & { remoteSpeaker?: unknown };

/** Ignore bad optional labels without losing any lines or moving the poll cursor. */
const readTranscriptLine = ({ remoteSpeaker, ...line }: WireTranscriptLine): TranscriptLine =>
  line.kind === 'speech' && line.speaker === 'others' && isRemoteSpeakerNumber(remoteSpeaker)
    ? { ...line, remoteSpeaker }
    : line;

/** A room's live call, its lines so far and the names to show them under. */
export type LiveCall = {
  call: TranscriptCall | null;
  lines: TranscriptLine[];
  names: Record<string, string | null>;
};

export type RefusalCode =
  | 'call-in-progress'
  | 'forbidden'
  | 'not-found'
  | 'invalid'
  | 'paused'
  | 'too-many-requests'
  | 'unavailable'
  | 'too-large'
  | 'unsupported-audio';

/** Optional external speech negotiation, separate from the call snapshot. */
export type ExternalJoinAnswer = {
  call?: Partial<TranscriptCall>;
  acceptedAudioTypes?: unknown;
} | null;

/** A call route MindRoom refused (`status`), or answered with something not JSON (status 0). */
export class TranscriptionApiError extends MindroomServerError {
  readonly code?: RefusalCode;

  /** When to try again, from `Retry-After`. */
  readonly retryAfterMs?: number;

  constructor(message: string, status: number, code?: RefusalCode, retryAfterMs?: number) {
    super(message, status);
    this.name = 'TranscriptionApiError';
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

/** MindRoom does not transcribe this room (or not for this person): nothing is shown or sent. */
export const isNotTranscribed = (error: unknown): boolean =>
  error instanceof MindroomServerError && (error.status === 403 || error.status === 404);

/** MindRoom could not be reached or failed: transcripts are unavailable for now. */
export const isUnavailable = (error: unknown): boolean =>
  error instanceof MindroomServerError && (error.status === 0 || error.status >= 500);

const refusal = async (response: Response): Promise<TranscriptionApiError> => {
  const { message, code, retryAfterMs } = await readMindroomRefusal(
    response,
    `Call transcripts request failed (${response.status}).`
  );
  return new TranscriptionApiError(
    message,
    response.status,
    code as RefusalCode | undefined,
    retryAfterMs
  );
};

/** MindRoom's call transcript routes for the signed-in person, sent with their client session. */
export type TranscriptionRoutes = MindroomFetch & {
  sendNow(path: string, init: MindroomRequestInit): Promise<void>;
};

export class TranscriptionClient {
  private readonly sessions: TranscriptionRoutes;

  private joinedTarget?: string;

  constructor(sessions: TranscriptionRoutes) {
    this.sessions = sessions;
  }

  /** Sends a call route with the session for its JSON. */
  private sendJson<T>(
    path: string,
    init: MindroomRequestInit,
    onAnswer?: (response: Response) => void
  ): Promise<T> {
    return readMindroomResponse(
      this.sessions,
      `${API_PATH}${path}`,
      this.onJoinedTarget(init),
      async (response) => {
        if (!response.ok) throw await refusal(response);
        try {
          const body = (await readMindroomJson(response)) as T;
          onAnswer?.(response);
          return body;
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          throw new TranscriptionApiError('MindRoom answered with something that is not JSON.', 0);
        }
      }
    );
  }

  private onJoinedTarget(init: MindroomRequestInit): MindroomRequestInit {
    return this.joinedTarget ? { ...init, targetKey: this.joinedTarget } : init;
  }

  /**
   * Puts this person in the room's live call, starting one if there is none; sent again while in
   * it, it is the heartbeat.
   */
  async join(roomId: string, signal?: AbortSignal, timeoutMs?: number): Promise<TranscriptCall> {
    let target: string | undefined;
    const { call } = await this.sendJson<{ call: TranscriptCall }>(
      `/rooms/${encodeURIComponent(roomId)}/call`,
      { method: 'POST', signal, timeoutMs },
      (response) => {
        target = responseTargetKeys.get(response);
      }
    );
    if (!call?.id) throw new TranscriptionApiError('MindRoom did not return a call ID.', 0);
    this.joinedTarget ??= target;
    return call;
  }

  async leave(callId: string, signal?: AbortSignal, timeoutMs?: number): Promise<void> {
    await this.sendJson(`/calls/${encodeURIComponent(callId)}/leave`, {
      method: 'POST',
      signal,
      timeoutMs,
    });
  }

  /** Leaves on the target that accepted the join, with keepalive for a direct session. */
  leaveNow(callId: string): Promise<void> {
    return this.sessions.sendNow(
      `${API_PATH}/calls/${encodeURIComponent(callId)}/leave`,
      this.onJoinedTarget({ method: 'POST' })
    );
  }

  /** Pauses or resumes transcription of the call for everyone in it. */
  async pause(
    callId: string,
    paused: boolean,
    signal?: AbortSignal,
    timeoutMs?: number
  ): Promise<TranscriptCall> {
    const { call } = await this.sendJson<{ call: TranscriptCall }>(
      `/calls/${encodeURIComponent(callId)}/pause`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paused }),
        signal,
        timeoutMs,
      }
    );
    return call;
  }

  /**
   * Sends one stretch of speech; MindRoom answers with its line, a gap, or null when it heard no
   * words in it.
   */
  async speech(
    callId: string,
    { wav, startedAt }: Pick<SpeechStretch, 'wav' | 'startedAt'>,
    signal?: AbortSignal
  ): Promise<TranscriptLine | null> {
    const form = new FormData();
    form.append('audio', wav, 'speech.wav');
    form.append('startedAt', startedAt.toISOString());
    const { line } = await this.sendJson<{ line: WireTranscriptLine | null }>(
      `/calls/${encodeURIComponent(callId)}/speech`,
      { method: 'POST', body: form, signal }
    );
    return line && readTranscriptLine(line);
  }

  /** The room's live call, with its lines after the line `after` (all of them without it). */
  async live(
    roomId: string,
    after?: string,
    signal?: AbortSignal,
    timeoutMs?: number,
    { agentOnly = false }: { agentOnly?: boolean } = {}
  ): Promise<LiveCall> {
    const cursor = after === undefined ? '' : `after=${encodeURIComponent(after)}`;
    const params = [agentOnly ? 'agentOnly=true' : '', cursor].filter(Boolean).join('&');
    const query = params ? `?${params}` : '';
    const live = await this.sendJson<Omit<LiveCall, 'lines'> & { lines: WireTranscriptLine[] }>(
      `/rooms/${encodeURIComponent(roomId)}/call${query}`,
      { method: 'GET', signal, timeoutMs }
    );
    return { ...live, lines: live.lines.map(readTranscriptLine) };
  }
}
