import {
  ClientEvent,
  createClient,
  IResultContext,
  ISearchResult,
  MatrixEvent,
  Room,
} from 'matrix-js-sdk';
import { keepSyncedEdits } from '../matrix/client/syncedEdits';
import { beforeAll, describe, expect, it } from 'vitest';
import { trustAgentsOfViewer } from '../matrix/protocol/untrustedContent';
import { parseRecallQuery } from './recallIndex';
import {
  projectSearchPages,
  deduplicateSearchHits,
  projectMessageSearchPage,
  type MessageSearchPage,
  type ResultItem,
} from './useMessageSearch';

type SearchResultOptions = {
  eventId: string;
  roomId?: string;
  ts: number;
  editTargetId?: string;
  content?: Record<string, unknown>;
  sender?: string;
};

const collapseThreadTitleHits = (
  pages: readonly MessageSearchPage[],
  query: ReturnType<typeof parseRecallQuery>,
  titles: import('../event-store/threads/threadSummaryState').ThreadSummaryStateMaps
) =>
  projectSearchPages(pages, query, () => null, undefined, {
    localTitle: (roomId, rootId) => titles.get(roomId)?.get(rootId),
  }).pages;

const makeSearchResult = ({
  eventId,
  roomId = '!room:example.org',
  ts,
  editTargetId,
  content,
  sender = '@alice:example.org',
}: SearchResultOptions): ISearchResult => ({
  rank: ts,
  result: {
    content: content ?? {
      ...(editTargetId
        ? {
            'm.new_content': {
              body: `${eventId} body`,
              msgtype: 'm.text',
            },
            'm.relates_to': {
              event_id: editTargetId,
              rel_type: 'm.replace',
            },
          }
        : {}),
      body: `${eventId} body`,
      msgtype: 'm.text',
    },
    event_id: eventId,
    origin_server_ts: ts,
    room_id: roomId,
    sender,
    type: 'm.room.message',
  },
  context: {} as IResultContext,
});

const getEventIds = (results: ISearchResult[]): string[] =>
  results.map((result) => result.result.event_id);

const deduplicateResults = (results: ISearchResult[]) =>
  deduplicateSearchHits(results, (hit) => hit.result);

describe('deduplicateResults', () => {
  it('passes through results without edits', () => {
    const results = [
      makeSearchResult({ eventId: '$one', ts: 100 }),
      makeSearchResult({ eventId: '$two', ts: 200 }),
    ];

    expect(getEventIds(deduplicateResults(results))).toEqual(['$one', '$two']);
  });

  it('keeps the edit instead of the original when both match', () => {
    const results = [
      makeSearchResult({ eventId: '$original', ts: 100 }),
      makeSearchResult({ eventId: '$edit', ts: 200, editTargetId: '$original' }),
    ];

    expect(getEventIds(deduplicateResults(results))).toEqual(['$edit']);
  });

  it('keeps only the latest edit when multiple edits match the same message', () => {
    const results = [
      makeSearchResult({ eventId: '$original', ts: 100 }),
      makeSearchResult({ eventId: '$edit-1', ts: 200, editTargetId: '$original' }),
      makeSearchResult({ eventId: '$edit-2', ts: 300, editTargetId: '$original' }),
      makeSearchResult({ eventId: '$edit-3', ts: 400, editTargetId: '$original' }),
    ];

    expect(getEventIds(deduplicateResults(results))).toEqual(['$edit-3']);
  });

  it('merges an edit into the original only when the same sender sent both', () => {
    const original = makeSearchResult({ eventId: '$original', ts: 100 });
    const otherSenderEdit = makeSearchResult({
      eventId: '$other-sender-edit',
      ts: 200,
      editTargetId: '$original',
      sender: '@bob:example.org',
    });
    const ownEdit = makeSearchResult({ eventId: '$own-edit', ts: 300, editTargetId: '$original' });

    expect(getEventIds(deduplicateResults([original, otherSenderEdit]))).toEqual([
      '$original',
      '$other-sender-edit',
    ]);
    expect(getEventIds(deduplicateResults([original, otherSenderEdit, ownEdit]))).toEqual([
      '$other-sender-edit',
      '$own-edit',
    ]);
  });

  it('keeps an edit-only match when the original is not present', () => {
    const results = [makeSearchResult({ eventId: '$edit', ts: 200, editTargetId: '$original' })];

    expect(getEventIds(deduplicateResults(results))).toEqual(['$edit']);
  });

  it('does not collapse results from different rooms', () => {
    const results = [
      makeSearchResult({ eventId: '$shared', roomId: '!one:example.org', ts: 100 }),
      makeSearchResult({ eventId: '$shared', roomId: '!two:example.org', ts: 200 }),
    ];

    expect(getEventIds(deduplicateResults(results))).toEqual(['$shared', '$shared']);
    expect(deduplicateResults(results).map((result) => result.result.room_id)).toEqual([
      '!one:example.org',
      '!two:example.org',
    ]);
  });

  it('does not collapse a redacted edit with the original', () => {
    const results = [
      makeSearchResult({ eventId: '$original', ts: 100 }),
      makeSearchResult({
        eventId: '$redacted-edit',
        ts: 200,
        content: {},
      }),
    ];

    expect(getEventIds(deduplicateResults(results))).toEqual(['$original', '$redacted-edit']);
  });

  it('preserves server ordering after removing losing duplicates', () => {
    const results = [
      makeSearchResult({ eventId: '$original', ts: 100 }),
      makeSearchResult({ eventId: '$other', roomId: '!two:example.org', ts: 150 }),
      makeSearchResult({ eventId: '$edit', ts: 200, editTargetId: '$original' }),
      makeSearchResult({ eventId: '$last', roomId: '!three:example.org', ts: 250 }),
    ];

    expect(getEventIds(deduplicateResults(results))).toEqual(['$other', '$edit', '$last']);
  });
});

/** An original as servers return it with its latest edit bundled (spec v1.7 and later). */
const withLatestEdit = (
  result: ISearchResult,
  editId: string,
  body: string,
  sender = result.result.sender
): ISearchResult => ({
  ...result,
  result: {
    ...result.result,
    unsigned: {
      'm.relations': {
        'm.replace': {
          event_id: editId,
          sender,
          content: {
            body: `* ${body}`,
            msgtype: 'm.text',
            'm.new_content': { body, msgtype: 'm.text' },
            'm.relates_to': { rel_type: 'm.replace', event_id: result.result.event_id },
          },
        },
      },
    },
  },
});

describe('deduplicateResults with a bundled latest edit', () => {
  it('keeps the original that carries the latest edit over an older edit that matched', () => {
    const original = withLatestEdit(
      makeSearchResult({ eventId: '$original', ts: 100 }),
      '$edit-2',
      'final text'
    );
    const olderEdit = makeSearchResult({ eventId: '$edit-1', ts: 200, editTargetId: '$original' });

    expect(getEventIds(deduplicateResults([olderEdit, original]))).toEqual(['$original']);
  });

  it('keeps the sender’s edit over an original that carries another sender’s bundled edit', () => {
    const original = withLatestEdit(
      makeSearchResult({ eventId: '$original', ts: 100 }),
      '$other-edit',
      'other text',
      '@bob:example.org'
    );
    const ownEdit = makeSearchResult({ eventId: '$edit-1', ts: 200, editTargetId: '$original' });

    expect(getEventIds(deduplicateResults([ownEdit, original]))).toEqual(['$edit-1']);
  });
});

describe('edits in the message search page', () => {
  beforeAll(() => trustAgentsOfViewer('@reader:example.org'));

  const visible = (results: ISearchResult[], term: string) =>
    collapseThreadTitleHits(
      [projectMessageSearchPage({ results, count: results.length })],
      parseRecallQuery(term),
      new Map()
    ).flatMap(({ groups }) =>
      groups.flatMap(({ items }) => items.map(({ event }) => event.event_id))
    );

  const placeholder = (eventId: string, latest: string) =>
    withLatestEdit(
      makeSearchResult({ eventId, ts: 100, content: { body: 'Thinking...', msgtype: 'm.text' } }),
      `${eventId}-edit`,
      latest
    );

  it('drops approval notices before deduplication and preserves pagination and hidden hits', () => {
    const notice = {
      msgtype: 'm.notice',
      body: 'Approval required',
      'io.mindroom.tool_approval': true,
    };
    const original = makeSearchResult({ eventId: '$original', ts: 100 });
    const approval = makeSearchResult({ eventId: '$card', ts: 150, content: notice });
    const edit = makeSearchResult({ eventId: '$edit', ts: 200, editTargetId: '$original' });
    edit.result.content['m.new_content'] = notice;
    const input = projectMessageSearchPage({
      results: [original, approval, edit],
      count: 20,
      next_batch: 'older',
    });
    const [page] = collapseThreadTitleHits([input], parseRecallQuery('approval'), new Map());
    expect(page).toBeDefined();
    expect(page?.groups.flatMap(({ items }) => items.map(({ event }) => event.event_id))).toEqual([
      '$original',
    ]);
    expect(page).toMatchObject({ count: 20, nextToken: 'older', hidden: 2 });
  });

  it('keeps the server hit for a quoted vowel mark between digits', () => {
    const results = ['3ー0', '3-0'].map((body, ts) =>
      makeSearchResult({ eventId: `$hit-${ts}`, ts, content: { body, msgtype: 'm.text' } })
    );
    expect(visible(results, '"ー"')).toEqual(['$hit-0']);
  });

  it('drops a hit whose latest edit no longer has the searched word', () => {
    const results = [
      placeholder('$answered', 'Hello from **Helper**. The plan has three steps.'),
      placeholder('$still', 'I was thinking about the launch plan.'),
      makeSearchResult({ eventId: '$plain', ts: 300, content: { body: 'Thinking about lunch' } }),
    ];

    expect(visible(results, 'Thinking')).toEqual(['$still', '$plain']);
  });

  it('drops a hit whose latest edit has the searched word only inside a longer word', () => {
    const results = [
      withLatestEdit(
        makeSearchResult({ eventId: '$hit', ts: 100, content: { body: 'Gamma will be ready.' } }),
        '$hit-edit',
        'The beta build is out.'
      ),
    ];

    expect(visible(results, 'be')).toEqual([]);
  });

  it.each([
    ['驳回', '我给你驳回了', '已经驳回了', '请补充材料'],
    ['修复bug', '请修复这个bug了', '已经修复好了', '请debug并补充材料'],
  ])(
    'compares edited hits for %s by CJK substring and spaced word',
    (term, body, kept, dropped) => {
      const hit = (eventId: string, latest: string) =>
        withLatestEdit(
          makeSearchResult({ eventId, ts: 100, content: { body, msgtype: 'm.text' } }),
          `${eventId}-edit`,
          latest
        );

      expect(visible([hit('$drop', dropped), hit('$keep', kept)], term)).toEqual(['$keep']);
    }
  );

  it('keeps a hit whose bundled edit another sender made', () => {
    const results = [
      withLatestEdit(
        makeSearchResult({ eventId: '$hit', ts: 100, content: { body: 'Thinking...' } }),
        '$other-edit',
        'Hello from **Helper**.',
        '@bob:example.org'
      ),
    ];

    expect(visible(results, 'Thinking')).toEqual(['$hit']);
  });

  it("keeps an agent's hit whose tool call is on its latest edit, out of its text", () => {
    // A reply's first text has its call's marker; its finished edit has the call's place instead.
    const working = (eventId: string, sender: string): ISearchResult => {
      const hit = withLatestEdit(
        makeSearchResult({
          eventId,
          ts: 100,
          sender,
          content: { body: '🔧 `walrus_count` [1] ⏳', msgtype: 'm.text' },
        }),
        `${eventId}-edit`,
        'Seven.'
      );
      const edit = hit.result.unsigned?.['m.relations']?.['m.replace'] as {
        content: { 'm.new_content': Record<string, unknown> };
      };
      edit.content['m.new_content']['io.mindroom.tool_trace'] = {
        version: 3,
        events: [{ type: 'tool_call_completed', tool_name: 'walrus_count', body_line: 0, at: 0 }],
      };
      return hit;
    };
    const results = [
      working('$agent', '@mindroom_helper:example.org'),
      working('$person', '@alice:example.org'),
    ];

    expect(visible(results, 'walrus_count')).toEqual(['$agent']);
  });

  it('keeps hits it cannot compare: edits, unedited messages and stemmed matches', () => {
    const results = [
      makeSearchResult({ eventId: '$edit', ts: 200, editTargetId: '$original' }),
      makeSearchResult({ eventId: '$unedited', ts: 300, content: { body: 'Thinking...' } }),
      // The server matched "think" in "thought"; neither text has the word as typed.
      withLatestEdit(
        makeSearchResult({ eventId: '$stemmed', ts: 400, content: { body: 'I thought so' } }),
        '$stemmed-edit',
        'Never mind'
      ),
    ];

    expect(visible(results, 'think')).toEqual(['$edit', '$unedited', '$stemmed']);
    expect(visible(results, '  ')).toHaveLength(3);
  });
});

describe('collapseThreadTitleHits', () => {
  const inThread = (rootId: string) => ({
    'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
  });
  const title = (
    eventId: string,
    rootId: string,
    roomId = '!a:example.org',
    text = 'Roadmap for the beta'
  ): ResultItem => {
    const { result, rank, context } = makeSearchResult({
      eventId,
      roomId,
      ts: 1,
      sender: '@mindroom_helper:example.org',
      content: {
        msgtype: 'm.notice',
        body: text,
        'io.mindroom.thread_summary': { version: 1, summary: text },
        ...inThread(rootId),
      },
    });
    return { event: result, rank, context };
  };
  const message = (eventId: string, roomId = '!a:example.org', content?: object): ResultItem => {
    const { result, rank, context } = makeSearchResult({
      eventId,
      roomId,
      ts: 1,
      content: { msgtype: 'm.text', body: 'Roadmap for the beta', ...content },
    });
    return { event: result, rank, context };
  };
  const page = (items: ResultItem[]): MessageSearchPage => ({
    highlights: ['roadmap'],
    items,
    hidden: 0,
  });
  const collapse = (...pages: MessageSearchPage[]) =>
    collapseThreadTitleHits(pages, parseRecallQuery('roadmap'), new Map()).map(
      ({ groups, hidden }) => ({
        groups: groups.map((group) => [group.roomId, group.items.map((i) => i.event.event_id)]),
        hidden,
      })
    );

  it('keeps one title per thread over every page, and every message people and agents wrote', () => {
    expect(
      collapse(
        page([title('$t3', '$root'), message('$said', '!a:example.org', inThread('$root'))]),
        {
          ...page([
            message('$same'),
            title('$t2', '$root'),
            title('$t1', '$root'),
            message('$next'),
          ]),
          hidden: 1,
        },
        page([title('$other', '$root', '!b:example.org'), title('$t4', '$another')])
      )
    ).toEqual([
      { groups: [['!a:example.org', ['$t3', '$said']]], hidden: 0 },
      { groups: [['!a:example.org', ['$same', '$next']]], hidden: 3 },
      // The same root id in another room is another thread.
      {
        groups: [
          ['!b:example.org', ['$other']],
          ['!a:example.org', ['$t4']],
        ],
        hidden: 0,
      },
    ]);
  });

  it.each([false, true])(
    'uses newer evidence without moving a ranked row (next page: %s)',
    (later) => {
      const old = { ...title('$old', '$root', undefined, 'Blue spark draft'), rank: 9 };
      const newer = title('$new', '$root', undefined, 'Blue spark approved');
      newer.event.origin_server_ts = 2;
      const reply = message('$reply', undefined, {
        body: 'Blue spark reply',
        ...inThread('$root'),
      });
      const first = { ...page(later ? [old, reply] : [old, reply, newer]), nextToken: 'more' };
      const pages = later ? [first, { ...page([newer]), hidden: 1 }] : [first];
      const [shown, second] = collapseThreadTitleHits(
        pages,
        parseRecallQuery('"blue spark"'),
        new Map()
      );
      expect(shown?.groups[0]?.items).toMatchObject([
        {
          ...old,
          target: { mainEventId: '$old', threadRootId: '$root', threadTitle: true },
          threadSummary: expect.objectContaining({
            eventId: '$new',
            summaryText: 'Blue spark approved',
          }),
        },
        reply,
      ]);
      expect(shown).toMatchObject({ hidden: later ? 0 : 1, nextToken: 'more' });
      if (later) expect(second).toMatchObject({ groups: [], hidden: 2 });
    }
  );

  it.each([
    ['roadmap', 'Roadmap draft', 'Budget approved', undefined, undefined],
    ['roadmap', 'Roadmap draft', 'Budget approved', 'Still roadmap', 'Still roadmap'],
    ['roadmap', 'Roadmap draft', 'Budget approved', 'Roadmaps', undefined],
    ['研究', '研究計画', '予算承認', '研究成果', '研究成果'],
    ['"resume"', 'Resume', 'Résumé', undefined, 'Résumé'],
  ])(
    'checks %s against an edited-away title and current snapshot (%s → %s; %s)',
    (term, original, edit, snapshot, expected) => {
      const { event, rank, context } = title('$notice', '$root', undefined, original);
      event.unsigned = {
        'm.relations': {
          'm.replace': {
            event_id: '$edit',
            sender: event.sender,
            origin_server_ts: 3,
            content: { 'm.new_content': title('$edit', '$root', undefined, edit).event.content },
          },
        },
      };
      const input = projectMessageSearchPage({ results: [{ result: event, rank, context }] });
      const titles = snapshot
        ? new Map([[event.room_id, new Map([['$root', { summaryText: snapshot, eventTs: 4 }]])]])
        : new Map();
      const [shown] = collapseThreadTitleHits([input], parseRecallQuery(term), titles);
      expect(shown?.groups[0]?.items[0]?.threadSummary?.summaryText).toBe(expected);
      expect(shown?.hidden).toBe(expected ? 0 : 1);
    }
  );

  it.each(['page', 'palette'] as const)(
    'matches the synced replacement of an unloaded original notice on %s',
    (surface) => {
      const stale = title('$notice', '$root', undefined, 'Blue spark draft');
      const { room_id: roomId, sender } = stale.event;
      const client = createClient({ baseUrl: 'https://example.org' });
      const room = new Room(roomId, client, '@me:example.org');
      const stop = keepSyncedEdits(client);
      const replacement = title('$edit', '$root', roomId, 'Budget approved');
      try {
        client.emit(
          ClientEvent.Event,
          new MatrixEvent({
            ...replacement.event,
            sender,
            origin_server_ts: stale.event.origin_server_ts + 1,
            content: {
              'm.new_content': replacement.event.content,
              'm.relates_to': { rel_type: 'm.replace', event_id: stale.event.event_id },
            },
          })
        );
        expect(room.findEventById(stale.event.event_id)).toBeUndefined();
        const project = (term: string) =>
          projectSearchPages([page([stale])], parseRecallQuery(term), () => room, undefined, {
            surface,
            localTitle: () => undefined,
          });
        expect(project('"blue spark"').pages[0]?.groups).toEqual([]);
        expect(project('"budget approved"').pages[0]?.groups[0]?.items[0]).toMatchObject({
          target: { mainEventId: stale.event.event_id, threadRootId: '$root', threadTitle: true },
          threadSummary: { summaryText: 'Budget approved', replacingEventId: '$edit' },
        });
      } finally {
        stop();
      }
    }
  );

  it('checks quotes against the title a thread has now', () => {
    const room = '!a:example.org';
    const pages = [
      page([
        title('$old', '$root', room, 'Roadmap sketch'),
        title('$new', '$root', room, 'Launch'),
      ]),
    ];
    const now = new Map([
      [room, new Map([['$root', { summaryText: 'Launch plan', messageCount: 2 }]])],
    ]);
    const shown = (term: string, titles = now) =>
      collapseThreadTitleHits(pages, parseRecallQuery(term), titles).flatMap(({ groups }) =>
        groups.flatMap(({ items }) => items.map(({ event }) => event.event_id))
      );
    expect(shown('"roadmap sketch"')).toEqual([]);
    expect(shown('roadmap sketch')).toEqual(['$old']);
    expect(shown('"launch plan"')).toEqual(['$old']);
    expect(shown('"roadmap sketch"', new Map())).toEqual([]);
  });
});
