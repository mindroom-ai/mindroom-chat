// @vitest-environment jsdom
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore, Provider } from 'jotai';
import { AgentCallTranscript } from './AgentCallTranscript';
import { activeCallAtom, callPanelRoomAtom, type ActiveCall } from '../callStore';
import type { CallState } from '../RoomCall';
import { TranscriptionApiError, type LiveCall, type TranscriptCall } from './api';
import {
  closeTranscriptPanel,
  openTranscriptPanel,
  restoresCallPanel,
  transcriptPanelAtom,
} from './transcriptPanel';
import { callTranscriptionAtom, liveTranscriptAtom } from './transcriptionState';

const CALL_ROOM = '!agent-call:example.org';
const ORIGIN = '!conversation:example.org';
const ANN = '@ann:example.org';
const AGENT = '@mindroom_helper:example.org';

const CALL: TranscriptCall = {
  id: 'agent-call-1',
  roomId: CALL_ROOM,
  rowEventId: null,
  startedAt: '2026-11-15T09:00:00Z',
  endedAt: null,
  members: [ANN, AGENT],
  pausedBy: null,
};

/** Each read of the live call, to answer; and every other route, which agent calls never send. */
const server = vi.hoisted(() => ({
  reads: [] as Array<{
    roomId: string;
    after: string | null;
    agentOnly: string | null;
    answer: (live: LiveCall) => void;
    fail: (error: unknown) => void;
  }>,
  other: vi.fn(),
}));

const transport = {
  send: (path: string, init?: RequestInit) =>
    new Promise<Response>((resolve, fail) => {
      if (init?.method !== 'GET') {
        server.other(path, init);
        fail(new Error('Agent calls only read transcripts.'));
        return;
      }
      const url = new URL(path, 'https://mindroom.example.org');
      server.reads.push({
        roomId: decodeURIComponent(url.pathname.split('/').at(-2) ?? ''),
        after: url.searchParams.get('after'),
        agentOnly: url.searchParams.get('agentOnly'),
        answer: (live) => resolve(Response.json(live)),
        fail,
      });
    }),
};
vi.mock('../../computer/useRoomMindroomServer', () => ({
  useRoomMindroomServer: () => ({ transport }),
}));
const mx = vi.hoisted(() => ({ getSafeUserId: () => '@ann:example.org' }));
vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => mx }));

/** A call whose phase a test sets. */
const fakeCall = () => {
  const listeners = new Set<() => void>();
  let state = { phase: 'connecting' } as CallState;
  const call = {
    room: { roomId: CALL_ROOM },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getState: () => state,
  };
  const set = (phase: CallState['phase']) =>
    act(() => {
      state = { ...state, phase };
      listeners.forEach((listener) => listener());
    });
  return { call, set };
};

let renderer: ReactTestRenderer | undefined;

const mount = (kind: ActiveCall['kind'] = 'agent') => {
  const store = createStore();
  const { call, set } = fakeCall();
  store.set(activeCallAtom, {
    kind,
    call,
    ...(kind === 'agent' ? { agentUserId: AGENT, origin: { roomId: ORIGIN } } : {}),
  } as unknown as ActiveCall);
  act(() => {
    renderer = create(
      <Provider store={store}>
        <AgentCallTranscript />
      </Provider>
    );
  });
  return { store, set };
};

/** Lets an answered read reach the atoms. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

const lastRead = () => {
  const read = server.reads[server.reads.length - 1];
  if (!read) throw new Error('no read');
  return read;
};

beforeEach(() => {
  server.reads = [];
  server.other.mockClear();
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  vi.useRealTimers();
});

describe('AgentCallTranscript', () => {
  it('reads the agent call once connected, without joining or sending speech', async () => {
    const { store, set } = mount();
    expect(server.reads).toHaveLength(0);

    set('connected');
    expect(lastRead()).toMatchObject({ roomId: CALL_ROOM, agentOnly: 'true' });
    // Before MindRoom answers there is nothing to show yet: no "joining" as a room call has.
    expect(store.get(callTranscriptionAtom)).toBeUndefined();

    lastRead().answer({
      call: CALL,
      lines: [
        {
          id: 'l1',
          callId: CALL.id,
          userId: AGENT,
          saidAt: '2026-11-15T09:00:04Z',
          seconds: 0,
          kind: 'speech',
          text: 'Hello, how can I help?',
        },
      ],
      names: { [ANN]: 'Ann', [AGENT]: 'Helper' },
    });
    await settle();
    expect(store.get(callTranscriptionAtom)).toEqual({ roomId: CALL_ROOM, status: 'transcribing' });
    expect(store.get(liveTranscriptAtom)).toMatchObject({
      roomId: CALL_ROOM,
      call: CALL,
      lines: [{ id: 'l1', text: 'Hello, how can I help?' }],
    });
    expect(server.other).not.toHaveBeenCalled();
  });

  it('ignores external results from an older server without advancing the agent cursor', async () => {
    vi.useFakeTimers();
    const { store, set } = mount();
    set('connected');
    const line = {
      id: 'agent-line',
      callId: CALL.id,
      userId: AGENT,
      saidAt: CALL.startedAt,
      seconds: 1,
      kind: 'speech' as const,
      text: 'Agent transcript',
    };
    const external = {
      call: { ...CALL, id: 'meeting-1', source: 'external' as const },
      lines: [{ ...line, id: 'external-line', callId: 'meeting-1', text: 'External transcript' }],
      names: {},
    };
    const nextRead = () =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
    lastRead().answer(external);
    await nextRead();
    expect(store.get(callTranscriptionAtom)).toBeUndefined();
    expect(store.get(liveTranscriptAtom)).toBeUndefined();
    expect(lastRead().after).toBeNull();

    lastRead().answer({ call: CALL, lines: [line], names: {} });
    await nextRead();
    expect(lastRead().after).toBe(line.id);
    lastRead().answer(external);
    await nextRead();
    expect(store.get(liveTranscriptAtom)).toMatchObject({ call: CALL, lines: [line] });
    expect(lastRead()).toMatchObject({ agentOnly: 'true', after: line.id });
  });

  it('shows nothing until MindRoom has the call, and says when it cannot be reached', async () => {
    const { store, set } = mount();
    set('connected');
    lastRead().answer({ call: null, lines: [], names: {} });
    await settle();
    expect(store.get(callTranscriptionAtom)).toBeUndefined();

    act(() => renderer?.unmount());
    const unreachable = mount();
    unreachable.set('connected');
    lastRead().fail(new TranscriptionApiError('Bad gateway', 502));
    await settle();
    expect(unreachable.store.get(callTranscriptionAtom)).toEqual({
      roomId: CALL_ROOM,
      status: 'unavailable',
    });
  });

  it('shows nothing where MindRoom does not transcribe agent calls', async () => {
    const { store, set } = mount();
    set('connected');
    lastRead().fail(new TranscriptionApiError('Not found', 404));
    await settle();
    expect(store.get(callTranscriptionAtom)).toBeUndefined();
  });

  it.each(['ended', 'failed'] as const)(
    'stops reading once the call has %s, and closes its transcript in the conversation',
    async (over) => {
      const { store, set } = mount();
      set('connected');
      lastRead().answer({ call: CALL, lines: [], names: {} });
      await settle();
      store.set(transcriptPanelAtom, { roomId: ORIGIN, replacedCall: true });

      set('reconnecting');
      expect(store.get(transcriptPanelAtom)).toEqual({ roomId: ORIGIN, replacedCall: true });

      // A failed call stays on screen until it is dismissed; its transcript closes at once.
      set(over);
      expect(store.get(callTranscriptionAtom)).toBeUndefined();
      expect(store.get(liveTranscriptAtom)).toBeUndefined();
      expect(store.get(transcriptPanelAtom)).toBeUndefined();
    }
  );

  it('closes its transcript in the conversation when the call goes away while connected', () => {
    const { store, set } = mount();
    set('connected');
    store.set(transcriptPanelAtom, { roomId: ORIGIN, replacedCall: true });

    act(() => store.set(activeCallAtom, undefined));
    expect(store.get(transcriptPanelAtom)).toBeUndefined();
  });

  it('leaves an external transcript in the conversation when the agent call goes away', () => {
    const { store, set } = mount();
    set('connected');
    const external = { roomId: ORIGIN, replacedCall: false, externalCallId: 'meeting-1' };
    store.set(transcriptPanelAtom, external);

    act(() => store.set(activeCallAtom, undefined));
    expect(store.get(transcriptPanelAtom)).toEqual(external);
  });

  it.each(['connected', 'ended', 'failed', 'replaced'] as const)(
    'keeps the folded external transcript untouched with the displaced call %s',
    (phase) => {
      const { store, set } = mount();
      set('connected');
      store.set(callPanelRoomAtom, ORIGIN);
      openTranscriptPanel(store, ORIGIN, false, 'meeting-1');
      openTranscriptPanel(store, ORIGIN, false, 'meeting-2');
      expect(store.get(callPanelRoomAtom)).toBeUndefined();
      const folded = store.get(transcriptPanelAtom);
      expect(folded?.externalCallId).toBe('meeting-2');

      if (phase === 'replaced') {
        // A call to the same agent can reuse the same call room and conversation.
        const next = fakeCall();
        next.set('connected');
        act(() =>
          store.set(activeCallAtom, {
            ...store.get(activeCallAtom)!,
            call: next.call as unknown as ActiveCall['call'],
          })
        );
      } else {
        set(phase);
      }
      // Room treats a new atom value as an explicit request to unfold the selected panel.
      expect(store.get(transcriptPanelAtom)).toBe(folded);
      expect(restoresCallPanel(store)).toBe(phase === 'connected');
      closeTranscriptPanel(store, ORIGIN);
      expect(store.get(callPanelRoomAtom)).toBe(phase === 'connected' ? ORIGIN : undefined);
    }
  );

  it('leaves room calls to their transcriber', () => {
    const { set } = mount('room');
    set('connected');
    expect(server.reads).toHaveLength(0);
  });
});
