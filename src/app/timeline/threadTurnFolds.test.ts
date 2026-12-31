import { trustAgentsOfViewer } from '../matrix/protocol/untrustedContent';
import { describe, expect, it } from 'vitest';
import type { MatrixEvent } from 'matrix-js-sdk';
import {
  planThreadTurnFolds,
  threadRowAuthor,
  viewThreadTurnFolds,
  type ThreadTurnFold,
  type ThreadTurnRules,
} from './threadTurnFolds';

/**
 * One row of a thread: `p` a person's message, `w` MindRoom's message that wakes an agent from
 * outside the thread, `a` an agent's message, `m` a quiet marker, `n` an agent's notice, `e` an
 * edit (no row of its own). Flags: `s` streaming or waiting on the reader, `h` hidden by another
 * plan, `r` a run's reply, `i` an attachment, `c` a card the reader opens.
 */
type Row = string;

trustAgentsOfViewer('@viewer:example.org');

const toEvent = (row: Row, index: number): MatrixEvent => {
  const [kind] = row;
  const id = `$${index}${row}`;
  return {
    getId: () => id,
    getTs: () => index,
    getType: () => 'm.room.message',
    getStateKey: () => undefined,
    getRelation: () => (kind === 'e' ? { rel_type: 'm.replace', event_id: '$0p' } : null),
    isRedaction: () => false,
    row,
  } as unknown as MatrixEvent;
};

const rowOf = (event: MatrixEvent): Row => (event as unknown as { row: Row }).row;

const plan = (rows: Row[], rules: Partial<ThreadTurnRules> = {}) => {
  const events = rows.map(toEvent);
  const folds = planThreadTurnFolds(events, {
    startsTurn: (event) => /^[pw]/.test(rowOf(event)),
    keepsRow: (event) => rowOf(event).includes('c'),
    isSkipped: (event) => rowOf(event).includes('h'),
    isAnswer: (event) => rowOf(event).startsWith('a'),
    answerRank: (event) => (rowOf(event).includes('r') ? 0 : rowOf(event).includes('i') ? 2 : 1),
    isQuietMarker: (event) => rowOf(event).startsWith('m'),
    holdsTurn: (event) => rowOf(event).includes('s'),
    pinnedIds: new Set(),
    lastTurnBusy: false,
    ...rules,
  });
  // Each fold as `hidden rows (count)`, rows by their index in `rows`.
  const at = (id: string) => Number(/^\$(\d+)/.exec(id)?.[1]);
  return folds.map((fold) => `${fold.hiddenIds.map(at).join(',')} (${fold.count})`);
};

describe('planThreadTurnFolds', () => {
  it('plans scheduled runs independently of completion, passing edits and hidden rows but not an audit or fork', () => {
    expect(
      plan(['p', 'w', 'e', 'wh', 'w', 'mh', 'w', 'w', 'as', 'w'], {
        scheduled: {
          qualifies: (event) => rowOf(event).startsWith('w'),
          isSkipped: (event) => rowOf(event).includes('h'),
          breakBefore: (event) => ['$5mh', '$7w'].includes(event.getId() ?? ''),
        },
        lastTurnBusy: true,
      })
    ).toEqual(['1,4 (2)', '6 (1)', '7 (1)', '9 (1)']);
  });

  it('does not fold across a history gap before a rowless edit', () => {
    const loadOlderAt = 2;
    expect(
      plan(['p', 'w', 'w', 'e', 'w', 'w'], {
        scheduled: {
          qualifies: (event) => rowOf(event).startsWith('w'),
          isSkipped: () => false,
          breakBefore: (_event, index) => index - 1 === loadOlderAt,
        },
      })
    ).toEqual(['1,2 (2)', '4,5 (2)']);
  });

  it.each<[string, Row[], string[]]>([
    [
      'folds the rows between the question and the last agent message',
      ['p', 'a', 'a', 'a'],
      ['1,2 (2)'],
    ],
    ['leaves a turn with one message before its answer', ['p', 'a', 'a'], []],
    ['leaves a turn without an agent message', ['p', 'm', 'm'], []],
    ['leaves a turn whose agent sent only notices', ['p', 'n', 'n', 'n'], []],
    ['keeps the markers after the answer in view', ['p', 'a', 'a', 'a', 'm', 'm'], ['1,2 (2)']],
    ['counts messages, not the quiet markers among them', ['p', 'a', 'm', 'a', 'a'], ['1,2,3 (2)']],
    ['needs two messages, however many markers', ['p', 'a', 'm', 'm', 'a'], []],
    ['answers with a message, not a notice', ['p', 'a', 'a', 'a', 'n'], ['1,2 (2)']],
    [
      'folds each turn on its own',
      ['p', 'a', 'a', 'a', 'p', 'a', 'a', 'a', 'a'],
      ['1,2 (2)', '5,6,7 (3)'],
    ],
    ['starts a turn at each of back-to-back messages', ['p', 'p', 'a', 'a', 'a'], ['2,3 (2)']],
    ['folds nothing before the first person message', ['a', 'a', 'a', 'p', 'a'], []],
    ['skips edits, which have no row', ['p', 'a', 'e', 'a', 'e', 'a', 'e'], ['1,3 (2)']],
    ['leaves rows other plans hide out of the count', ['p', 'a', 'ah', 'a'], []],
    ['leaves singleton messages on either side of a card visible', ['p', 'a', 'ac', 'a', 'a'], []],
    [
      'folds consecutive groups on either side of a card',
      ['p', 'a', 'a', 'ac', 'a', 'm', 'a', 'a'],
      ['1,2 (2)', '4,5,6 (2)'],
    ],
    ['leaves cards out of the count', ['p', 'a', 'ac', 'ac', 'a'], []],
    [
      'starts a turn at a wake-up from outside the thread, one no row shows too',
      ['p', 'ar', 'ac', 'ac', 'ac', 'wh', 'ar'],
      [],
    ],
    [
      'folds a wake-up turn on its own',
      ['p', 'a', 'a', 'a', 'w', 'a', 'a', 'ar'],
      ['1,2 (2)', '5,6 (2)'],
    ],
    [
      "keeps a job's follow-up reply in its turn, which posts nothing before it",
      ['p', 'ar', 'a', 'ar'],
      ['1,2 (2)'],
    ],
    [
      'keeps a turn with a streaming reply unfolded',
      ['p', 'a', 'as', 'a', 'p', 'a', 'a', 'a'],
      ['5,6 (2)'],
    ],
    ['keeps a turn whose hidden request waits unfolded', ['p', 'a', 'mhs', 'a', 'a'], []],
    [
      "answers with the last run's reply, what the run posted after it in view",
      ['p', 'ar', 'a', 'ar', 'a', 'ai', 'ai'],
      ['1,2 (2)'],
    ],
    ["leaves a turn whose run's reply comes first", ['p', 'ar', 'a', 'ai', 'ai'], []],
    [
      'keeps text the run posted after its reply in view, not the reply folded',
      ['p', 'ar', 'a', 'ar', 'a', 'a'],
      ['1,2 (2)'],
    ],
    [
      'answers without a run with the last message that is not an attachment',
      ['p', 'a', 'a', 'a', 'ai', 'ai'],
      ['1,2 (2)'],
    ],
    ['answers with the last attachment when all are', ['p', 'ai', 'ai', 'ai'], ['1,2 (2)']],
  ])('%s', (_name, rows, expected) => {
    expect(plan(rows)).toEqual(expected);
  });

  it('folds the newest turn only once the thread stops working on it', () => {
    const rows = ['p', 'a', 'a', 'a', 'p', 'a', 'a', 'a'];
    expect(plan(rows, { lastTurnBusy: true })).toEqual(['1,2 (2)']);
    expect(plan(rows)).toEqual(['1,2 (2)', '5,6 (2)']);
  });

  it('keeps an earlier turn unfolded while its row waits, whatever came after it', () => {
    // An unanswered question in the first turn holds it, though the person wrote since.
    const rows = ['p', 'as', 'a', 'a', 'p', 'a', 'a', 'a'];
    expect(plan(rows)).toEqual(['5,6 (2)']);
  });

  it('keeps both groups unfolded if either would hide a pinned row', () => {
    const rows = ['p', 'a', 'a', 'ac', 'a', 'a', 'a'];
    expect(plan(rows, { pinnedIds: new Set(['$5a']) })).toEqual([]);
    expect(plan(rows, { pinnedIds: new Set(['$3ac']) })).toEqual(['1,2 (2)', '4,5 (2)']);
  });

  it('keeps a turn unfolded that would hide a pinned row', () => {
    const rows = ['p', 'a', 'a', 'a', 'p', 'a', 'a', 'a'];
    // The route opened the second turn's first reply; the answer itself may be pinned.
    expect(plan(rows, { pinnedIds: new Set(['$5a', '$3a']) })).toEqual(['1,2 (2)']);
  });
});

describe('viewThreadTurnFolds', () => {
  const folds: ThreadTurnFold[] = [
    { hiddenIds: ['$1', '$2'], count: 2 },
    { hiddenIds: ['$5', '$6', '$7'], count: 3 },
  ];

  it('hides closed groups after the row where they draw the break', () => {
    const view = viewThreadTurnFolds(folds, (fold) => fold === folds[1]);
    expect([...view.hiddenIds]).toEqual(['$2']);
    expect([...view.closedAnchorById]).toEqual([
      ['$1', '$1'],
      ['$2', '$1'],
    ]);
    expect([...view.breaks]).toEqual([
      ['$1', { fold: folds[0], open: false }],
      ['$5', { fold: folds[1], open: true }],
    ]);
  });

  it('lets a closed scheduled break keep unread and stand in for its last reply target', () => {
    const fold = { hiddenIds: ['$first', '$last'], count: 2, scheduled: { firstTs: 0, lastTs: 1 } };
    const view = viewThreadTurnFolds([fold], () => false);
    expect(view.breaks.get(view.closedAnchorById.get('$last')!)?.row).toMatchObject({
      dated: true,
      unread: true,
      replyAnchorId: '$last',
    });
  });

  it('shows nothing without folds', () => {
    const view = viewThreadTurnFolds([], () => false);
    expect(view.hiddenIds.size).toBe(0);
    expect(view.breaks.size).toBe(0);
  });
});

describe('threadRowAuthor', () => {
  const event = ({
    type = 'm.room.message',
    sender = '@sam:example.org',
    content = { msgtype: 'm.text', body: 'Hello' },
    stateKey,
    redacted = false,
    failed = false,
  }: {
    type?: string;
    sender?: string;
    content?: Record<string, unknown>;
    stateKey?: string;
    redacted?: boolean;
    failed?: boolean;
  }) =>
    ({
      getType: () => type,
      getSender: () => sender,
      getContent: () => content,
      getStateKey: () => stateKey,
      isRedacted: () => redacted,
      isDecryptionFailure: () => failed,
    }) as unknown as MatrixEvent;
  const AGENT = '@mindroom_helper:example.org';

  it.each<[string, MatrixEvent, string]>([
    ["a person's message", event({}), 'person'],
    ["a person's sticker", event({ type: 'm.sticker', content: { body: 'sticker' } }), 'person'],
    ["an agent's message", event({ sender: AGENT }), 'agent'],
    [
      'a message with agent run metadata from an untrusted sender',
      event({ content: { body: 'Done', 'io.mindroom.ai_run': { status: 'completed' } } }),
      'person',
    ],
    ["a person's redacted message", event({ redacted: true, content: {} }), 'person'],
    ["an agent's redacted message", event({ sender: AGENT, redacted: true, content: {} }), 'agent'],
    ['a message not decrypted', event({ type: 'm.room.encrypted', content: {} }), 'unknown'],
    ['a message that failed to decrypt', event({ failed: true }), 'unknown'],
    [
      "an agent's message not decrypted",
      event({ sender: AGENT, type: 'm.room.encrypted' }),
      'unknown',
    ],
    ['a membership notice', event({ type: 'm.room.member', stateKey: '@sam:example.org' }), 'none'],
    ['a tool approval card', event({ type: 'io.mindroom.tool_approval', sender: AGENT }), 'none'],
  ])('reads %s', (_name, row, author) => {
    expect(threadRowAuthor(row)).toBe(author);
  });
});
