// @vitest-environment jsdom
import { createClient, MatrixEvent, Room, SyncState } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { readRecallVectorBlock, writeRecallVectors } from '../event-store/cache/eventRepository';
import type { RecallEntry } from './recallHistory';
import { CALL_NOTES_KEY, CALL_ROW_KEY } from '../matrix/protocol/callRow';
import { CALL_TRANSCRIPT_KEY } from '../matrix/protocol/callTranscript';
import { projectRecallMessage } from './recallSources';
import { createRecallMeaning } from './recallMeaning';
import { RecallProviderError, type RecallProvider } from './recallProvider';

const createRuntime = (allowed: () => boolean, drift = vi.fn()) => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  const mx = createClient({ baseUrl: 'https://matrix.example' });
  const history = {
    worker: { stop: vi.fn(), send: vi.fn() },
    entries: new Map(),
    current: vi.fn(() => false),
    evidence: vi.fn(),
  };
  const meaning = createRecallMeaning(mx, 'fixture', history, allowed, vi.fn(), drift);
  return meaning;
};
const testProvider = (embed: RecallProvider['embed']): RecallProvider => ({
  destination: 'https://embedding.example',
  provider: 'fixture',
  model: 'fixture',
  tags: [],
  signature: 'fixture',
  dimensions: 2,
  maxBatch: 4,
  embed,
});
vi.mock('../event-store/cache/eventRepository', () => ({
  readRecallVectorBlock: vi.fn(),
  writeRecallVectors: vi.fn(),
}));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it('does not dispatch a query after the account revokes consent', async () => {
  let approved = true;
  const meaning = createRuntime(() => approved);
  const embed = vi.fn(async () => [Float32Array.of(1, 0)]);
  try {
    meaning.ready(testProvider(embed));
    const signal = new AbortController().signal;
    await expect(meaning.query('sample question', signal)).resolves.toEqual(Float32Array.of(1, 0));
    approved = false;
    await expect(meaning.query('should not leave the device', signal)).resolves.toBeUndefined();
    expect(embed).toHaveBeenCalledTimes(1);
  } finally {
    meaning.stop();
  }
});

it('invalidates the provider after width drift and does not dispatch again', async () => {
  const review = vi.fn();
  const meaning = createRuntime(() => true, review);
  const embed = vi.fn(async () => {
    throw new RecallProviderError('changed');
  });
  try {
    meaning.ready(testProvider(embed));
    const signal = new AbortController().signal;
    await expect(meaning.query('sample question', signal)).resolves.toBeUndefined();
    expect(review).toHaveBeenCalledOnce();
    expect(meaning.status()).toMatchObject({ state: 'changed', ready: false });
    await expect(meaning.query('another question', signal)).resolves.toBeUndefined();
    expect(embed).toHaveBeenCalledTimes(1);
  } finally {
    meaning.stop();
  }
});

const documentRuntime = () => {
  vi.useFakeTimers();
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const mx = createClient({ baseUrl: 'https://matrix.example' });
  vi.spyOn(mx, 'getSyncState').mockReturnValue(SyncState.Syncing);
  const entry: RecallEntry = {
    roomId: '!room:example.test',
    key: 'message',
    sender: '@writer:example.test',
    sourceIds: ['$one'],
    revision: '$one',
    stamp: 'stamp',
    eventId: '$one',
    timestamp: 1,
    encrypted: false,
    text: 'Document prose',
    kind: 'message',
  };
  const history = {
    entries: new Map([[entry.key, entry]]),
    worker: { stop: vi.fn(), send: vi.fn() },
    current: () => true,
    evidence: vi.fn(async () => ({
      lease: { sessionId: 'fixture', roomId: entry.roomId, generation: 0, roomGeneration: 0 },
      proof: new Map([['$one', 'proof']]),
    })),
  };
  const changed = vi.fn();
  const runtime = createRecallMeaning(mx, 'fixture', history, () => true, changed, vi.fn());
  const embed = vi.fn(async () => [Float32Array.of(1, 0)]);
  runtime.ready(testProvider(embed));
  return { runtime, entry, changed, embed };
};

it.each(['read', 'quota'])(
  'stops document dispatch when vector storage fails (%s)',
  async (error) => {
    vi.mocked(readRecallVectorBlock).mockResolvedValue({ rows: [] });
    if (error === 'read')
      vi.mocked(readRecallVectorBlock).mockRejectedValue(new Error('Unavailable'));
    else
      vi.mocked(writeRecallVectors).mockRejectedValue(
        new DOMException('Full', 'QuotaExceededError')
      );
    const { runtime, entry, embed, changed } = documentRuntime();
    try {
      runtime.put(entry);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(runtime.status().cacheLimited).toBe(true);
      expect(embed).toHaveBeenCalledTimes(error === 'read' ? 0 : 1);
      changed.mockClear();
      await runtime.rank(Float32Array.of(1, 0), new AbortController().signal, vi.fn());
      await runtime.rank(Float32Array.of(1, 0), new AbortController().signal, vi.fn());
      expect(changed).not.toHaveBeenCalled();
      expect(readRecallVectorBlock).toHaveBeenCalledOnce();
    } finally {
      runtime.stop();
    }
  }
);

it.each(['native', 'external'])(
  'sends only projected %s call notes to the shared document input',
  async (source) => {
    vi.mocked(readRecallVectorBlock).mockResolvedValue({ rows: [] });
    const { runtime, entry, embed } = documentRuntime();
    const mx = createClient({ baseUrl: 'https://matrix.example', userId: entry.sender });
    const room = new Room(entry.roomId, mx, entry.sender);
    const root = new MatrixEvent({
      event_id: '$call',
      room_id: room.roomId,
      sender: entry.sender,
      type: 'm.room.message',
      content: { msgtype: 'm.notice', body: 'Call ended', [CALL_ROW_KEY]: { call_id: 'call-1' } },
    });
    const turn = 'Hidden spoken words';
    const call = {
      duration_seconds: 120,
      turns: [{ sender: entry.sender, text: turn, offset_seconds: 12 }],
    };
    const put = (content: object, inThread?: MatrixEvent) => {
      const event = new MatrixEvent({
        event_id: entry.eventId,
        room_id: room.roomId,
        sender: entry.sender,
        type: 'm.room.message',
        content: { msgtype: 'm.text', format: 'org.matrix.custom.html', ...content },
      });
      const projected = projectRecallMessage(room, event, [], inThread, new Set());
      if (projected) runtime.put(Object.assign(entry, projected));
    };
    try {
      put({
        body: `📞 Voice call · 2 min\n\nTranscript\n\n[0:12] Speaker: ${turn}`,
        formatted_body: `<p>📞 Voice call · 2 min</p><details><summary>Transcript</summary><p>[0:12] <strong>Speaker</strong>: ${turn}</p></details>`,
        [CALL_TRANSCRIPT_KEY]: call,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(embed).not.toHaveBeenCalled();
      put(
        {
          msgtype: 'm.notice',
          body:
            source === 'native'
              ? 'Visible notes'
              : `Visible notes\n\nTranscript (Others are unidentified, not the recorder):\n\nOthers: ${turn}`,
          'm.relates_to': {
            rel_type: 'm.thread',
            event_id: '$call',
            is_falling_back: true,
            'm.in_reply_to': { event_id: '$call' },
          },
          formatted_body: '<p>Visible notes</p>',
          [CALL_NOTES_KEY]: { call_id: 'call-1' },
          [CALL_TRANSCRIPT_KEY]: source === 'native' ? call : { ...call, source },
        },
        root
      );
      await vi.advanceTimersByTimeAsync(5_000);
      expect(embed).toHaveBeenCalledExactlyOnceWith(
        'document',
        ['Visible notes'],
        expect.any(AbortSignal),
        expect.any(Function)
      );
    } finally {
      runtime.stop();
    }
  }
);
