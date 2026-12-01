import { createClient, Direction, MatrixEvent, RelationType, Room } from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { summarizeThreadConversationCost } from './threadConversationCost';
import { summarizeLoadedThreadCost } from '../../threads/threadLiveStatus';
import { createEditRelationsView } from '../../threads/fork/editRelationsView';

const AGENT = '@mindroom_code:example.org';
const PERSON = '@alice:example.org';

const message = (id: string, sender: string, usd?: string, extra: Record<string, unknown> = {}) =>
  new MatrixEvent({
    type: 'm.room.message',
    event_id: id,
    room_id: '!room:example.org',
    sender,
    content: {
      msgtype: 'm.text',
      body: id,
      ...(usd === undefined
        ? {}
        : { 'io.mindroom.ai_run': { version: 1, status: 'completed', cost: { usd } } }),
      ...extra,
    },
  });

const edit = (id: string, targetId: string, usd: string) =>
  new MatrixEvent({
    type: 'm.room.message',
    event_id: id,
    room_id: '!room:example.org',
    sender: AGENT,
    content: {
      msgtype: 'm.text',
      body: '* edited',
      'm.new_content': {
        msgtype: 'm.text',
        body: 'edited',
        'io.mindroom.ai_run': { version: 1, status: 'completed', cost: { usd } },
      },
      'm.relates_to': { rel_type: 'm.replace', event_id: targetId },
    },
  });

const loaded = { sdkLoaded: true, canPaginateBack: false, hasMoreCachedBack: false };
const isTrustedSender = (userId: string) => userId === AGENT;

describe('summarizeThreadConversationCost', () => {
  it('sums priced agent replies in order', () => {
    const cost = summarizeThreadConversationCost(
      [message('$root', PERSON), message('$r1', AGENT, '0.01'), message('$r2', AGENT, '0.02')],
      { history: loaded, isTrustedSender }
    );

    expect(cost?.byEventId.get('$r1')).toEqual({ usd: 0.01, replyCount: 1, hasUnknownCost: false });
    expect(cost?.byEventId.get('$r2')?.usd).toBeCloseTo(0.03);
    expect(cost?.byEventId.get('$r2')?.replyCount).toBe(2);
    expect(cost?.replies).toEqual([
      { eventId: '$r1', usd: 0.01 },
      { eventId: '$r2', usd: 0.02 },
    ]);
  });

  it("uses the latest edit's cost", () => {
    const original = message('$r1', AGENT);
    const latest = edit('$e1', '$r1', '0.5');
    const cost = summarizeThreadConversationCost([original, latest], {
      history: loaded,
      isTrustedSender,
      getContent: (event) =>
        event === original
          ? (latest.getContent()['m.new_content'] as Record<string, unknown>)
          : event.getContent(),
    });

    expect(cost?.byEventId.get('$r1')).toEqual({ usd: 0.5, replyCount: 1, hasUnknownCost: false });
    expect(cost?.byEventId.has('$e1')).toBe(false);
  });

  it('treats the ciphertext bundle of an already readable latest edit as known spend', async () => {
    const mx = createClient({ baseUrl: 'https://example.org' });
    const room = new Room('!room:example.org', mx, PERSON);
    const timelineSet = room.getUnfilteredTimelineSet();
    const encrypted = (clear: MatrixEvent, ts: number) => {
      const ciphertext = new MatrixEvent({
        ...clear.event,
        type: 'm.room.encrypted',
        origin_server_ts: ts,
        content: { 'm.relates_to': clear.getRelation() ?? undefined, ciphertext: 'opaque' },
      });
      ciphertext['setClearData']({
        clearEvent: { type: clear.getType(), content: clear.getContent() },
      });
      return ciphertext;
    };
    const target = encrypted(message('$r1', AGENT), 1);
    const progress = encrypted(edit('$progress', '$r1', '1'), 2);
    const finish = encrypted(edit('$finish', '$r1', '2'), 3);
    target.setUnsigned({ 'm.relations': { 'm.replace': finish.event } });
    await timelineSet.relations.aggregateChildEvent(progress, timelineSet, target);
    await timelineSet.relations.aggregateChildEvent(finish, timelineSet, target);

    const cost = summarizeThreadConversationCost([target], {
      history: loaded,
      isTrustedSender,
      getTimelineSet: () => timelineSet,
    });
    expect(cost?.complete).toBe(true);
    expect(cost?.byEventId.get('$r1')).toEqual({ usd: 2, replyCount: 1, hasUnknownCost: false });
  });

  it.each([true, false])(
    'keeps explicit final spend and usage exact unless an unreadable edit is newer (%s)',
    async (newer) => {
      const mx = createClient({ baseUrl: 'https://example.org' });
      const room = new Room('!room:example.org', mx, PERSON);
      const timeline = room.getUnfilteredTimelineSet();
      const original = message('$r1', AGENT);
      const reply = new MatrixEvent({ ...original.event, type: 'm.room.encrypted', content: {} });
      reply['setClearData']({
        clearEvent: { type: original.getType(), content: original.getContent() },
      });
      const finish = new MatrixEvent({
        ...edit('$finish', '$r1', '2').event,
        origin_server_ts: 2,
        content: {
          'm.relates_to': { rel_type: RelationType.Replace, event_id: '$r1' },
          'm.new_content': message('$r1', AGENT, undefined, {
            'io.mindroom.ai_run': {
              version: 1,
              cost: { usd: 2 },
              usage: { input_tokens: 100, output_tokens: 50 },
            },
          }).getContent(),
        },
      });
      reply.makeReplaced(finish);
      const opaque = new MatrixEvent({
        ...finish.event,
        event_id: '$opaque',
        origin_server_ts: newer ? 3 : 1,
        type: 'm.room.encrypted',
        content: { 'm.relates_to': finish.getRelation() ?? undefined },
      });
      // The SDK does not aggregate unreadable edits; use the same relations view as a detached read.
      await timeline.relations.aggregateChildEvent(finish, timeline, reply);
      const relations = createEditRelationsView([opaque])(timeline);
      const cost = summarizeThreadConversationCost([reply], {
        history: loaded,
        isTrustedSender,
        getTimelineSet: () => relations,
      });
      expect(cost?.complete).toBe(!newer);
      expect(cost?.byEventId.get('$r1')).toMatchObject({ usd: 2, hasUnknownCost: newer });
      expect(cost?.tokensByEventId.get('$r1')).toMatchObject({
        counts: { input: 100, output: 50 },
        hasUnknownUsage: newer,
      });
    }
  );

  it('ignores costs from non-agent senders', () => {
    const cost = summarizeThreadConversationCost(
      [message('$r1', AGENT, '0.01'), message('$fake', PERSON, '100')],
      { history: loaded, isTrustedSender }
    );

    expect(cost?.replies).toEqual([{ eventId: '$r1', usd: 0.01 }]);
    expect(cost?.byEventId.has('$fake')).toBe(false);
  });

  it('ignores costs from ignored senders', () => {
    const cost = summarizeThreadConversationCost([message('$r1', AGENT, '0.01')], {
      history: loaded,
      isTrustedSender,
      ignoredUserIds: new Set([AGENT]),
    });

    expect(cost).toBeUndefined();
  });

  it("counts the subagents' cost on the reply that received their results", () => {
    const run = (cost: Record<string, string>) => ({
      'io.mindroom.ai_run': { version: 1, status: 'completed', cost },
    });
    const cost = summarizeThreadConversationCost(
      [
        message('$r1', AGENT, undefined, run({ usd: '0.01', subagents_usd: '0.25' })),
        message('$r2', AGENT, undefined, run({ subagents_usd: '0.5' })),
      ],
      { history: loaded, isTrustedSender }
    );

    expect(cost?.replies).toEqual([
      { eventId: '$r1', usd: 0.26 },
      { eventId: '$r2', usd: 0.5 },
    ]);
    expect(cost?.byEventId.get('$r1')).toEqual({ usd: 0.26, replyCount: 1, hasUnknownCost: false });
    expect(cost?.byEventId.get('$r2')).toEqual({ usd: 0.76, replyCount: 2, hasUnknownCost: false });
  });

  it.each(['cancelled', 'error', 'interrupted'])(
    "is a lower bound when a reply ended %s with only its subagents' cost",
    (status) => {
      const cost = summarizeThreadConversationCost(
        [
          message('$r1', AGENT, '0.01'),
          message('$r2', AGENT, undefined, {
            'io.mindroom.ai_run': { version: 1, status, cost: { subagents_usd: '0.5' } },
          }),
        ],
        { history: loaded, isTrustedSender }
      );

      expect(cost?.complete).toBe(false);
      expect(cost?.byEventId.get('$r2')).toEqual({
        usd: 0.51,
        replyCount: 2,
        hasUnknownCost: true,
      });
    }
  );

  it.each([
    ['cancelled', undefined, false, true],
    ['error', true, true, true],
    ['error', false, false, false],
  ] as const)(
    'keeps earlier totals exact when a later %s has cost_unknown=%s',
    (status, costUnknown, priced, unknown) => {
      const cost = summarizeThreadConversationCost(
        [
          message('$r1', AGENT, '0.01'),
          message('$ended', AGENT, undefined, {
            'io.mindroom.ai_run': {
              version: 1,
              status,
              cost_unknown: costUnknown,
              ...(priced ? { cost: { usd: '0.02' } } : {}),
            },
          }),
          message('$r3', AGENT, undefined, {
            'io.mindroom.ai_run': {
              version: 1,
              status: 'completed',
              cost: { usd: '0.03' },
              usage: { output_tokens: 50 },
            },
          }),
        ],
        { history: loaded, isTrustedSender }
      );
      expect(cost?.historyComplete).toBe(true);
      expect(cost?.byEventId.get('$r1')?.hasUnknownCost).toBe(false);
      expect(cost?.byEventId.get('$r3')?.hasUnknownCost).toBe(unknown);
      expect(cost?.tokensByEventId.get('$r3')?.hasUnknownUsage).toBe(true);
      expect(cost?.complete).toBe(!unknown);
    }
  );

  it('counts unreadable agent spend as unknown independently of missing fork history', () => {
    const encrypted = new MatrixEvent({
      type: 'm.room.encrypted',
      event_id: '$encrypted',
      sender: AGENT,
    });
    const cost = summarizeThreadConversationCost([encrypted, message('$r1', AGENT, '0.01')], {
      history: { ...loaded, prefixComplete: false },
      isTrustedSender,
    });
    expect(cost?.historyComplete).toBe(false);
    expect(cost?.byEventId.get('$r1')?.hasUnknownCost).toBe(true);
  });

  it('skips replies without cost', () => {
    const cost = summarizeThreadConversationCost(
      [message('$r1', AGENT), message('$r2', AGENT, '0.02')],
      { history: loaded, isTrustedSender }
    );

    expect(cost?.replies).toEqual([{ eventId: '$r2', usd: 0.02 }]);
    expect(cost?.byEventId.has('$r1')).toBe(false);
  });

  it("is a lower bound when an agent's run stopped or failed without a cost", () => {
    const ended = (id: string, status: string, sender = AGENT) =>
      message(id, sender, undefined, { 'io.mindroom.ai_run': { version: 1, status } });
    const complete = (events: MatrixEvent[]) =>
      summarizeThreadConversationCost([message('$r1', AGENT, '0.01'), ...events], {
        history: loaded,
        isTrustedSender,
      })?.complete;

    expect(complete([ended('$r2', 'cancelled')])).toBe(false);
    expect(complete([ended('$r2', 'error')])).toBe(false);
    // A completed run without a cost used no priced model, and only agents' metadata counts.
    expect(complete([ended('$r2', 'completed')])).toBe(true);
    expect(complete([ended('$r2', 'cancelled', PERSON)])).toBe(true);
  });

  it("is a lower bound when an agent's reply ended in a stopped or failed note without run metadata", () => {
    // The backend's terminal note: the reply's text and stream status, no io.mindroom.ai_run.
    const note = (id: string, status: string) =>
      message(id, AGENT, undefined, { 'io.mindroom.stream_status': status });
    const complete = (events: MatrixEvent[]) =>
      summarizeThreadConversationCost([message('$r1', AGENT, '0.01'), ...events], {
        history: loaded,
        isTrustedSender,
      })?.complete;

    expect(complete([note('$r2', 'cancelled')])).toBe(false);
    expect(complete([note('$r2', 'error')])).toBe(false);
    expect(complete([note('$r2', 'interrupted')])).toBe(false);
    expect(complete([note('$r2', 'completed')])).toBe(true);
  });

  it('returns undefined when nothing is priced', () => {
    expect(
      summarizeThreadConversationCost([message('$root', PERSON), message('$r1', AGENT)], {
        history: loaded,
        isTrustedSender,
      })
    ).toBeUndefined();
  });

  it("sums each agent reply's own tokens through each reply, priced or not", () => {
    const used = (usage: Record<string, number>, cost?: Record<string, string>) => ({
      'io.mindroom.ai_run': { version: 1, status: 'completed', usage, cost },
    });
    const cost = summarizeThreadConversationCost(
      [
        message('$root', PERSON, undefined, used({ input_tokens: 999 })),
        message(
          '$r1',
          AGENT,
          undefined,
          used(
            {
              input_tokens: 2_000,
              cache_read_tokens: 1_250_000,
              cache_write_tokens: 240_600,
              uncached_input_tokens: 242_000,
              output_tokens: 2_700,
            },
            // The subagents' cost counts, but the metadata carries no tokens of theirs.
            { usd: '0.4', subagents_usd: '0.1' }
          )
        ),
        // An unpriced model's reply has no cost but still used tokens.
        message('$r2', AGENT, undefined, used({ input_tokens: 300, output_tokens: 20 })),
      ],
      { history: loaded, isTrustedSender }
    );

    const r1 = { cacheRead: 1_250_000, cacheWrite: 240_600, notCached: 1_400, output: 2_700 };
    expect(cost?.tokensByEventId.get('$r1')).toEqual({
      counts: r1,
      replyCount: 1,
      hasUnknownUsage: false,
    });
    // A reply without a cache split adds to the input as a whole, so the parts still add up.
    expect(cost?.tokensByEventId.get('$r2')).toEqual({
      counts: { ...r1, input: 300, output: 2_720 },
      replyCount: 2,
      hasUnknownUsage: false,
    });
    expect(cost?.tokensByEventId.has('$root')).toBe(false);
    expect(cost?.replies).toEqual([{ eventId: '$r1', usd: 0.5 }]);
  });

  it('sums tokens when no reply is priced', () => {
    const cost = summarizeThreadConversationCost(
      [
        message('$r1', AGENT, undefined, {
          'io.mindroom.ai_run': { version: 1, status: 'completed', usage: { output_tokens: 5 } },
        }),
      ],
      { history: loaded, isTrustedSender }
    );

    expect(cost?.replies).toEqual([]);
    expect(cost?.tokensByEventId.get('$r1')).toEqual({
      counts: { output: 5 },
      replyCount: 1,
      hasUnknownUsage: false,
    });
  });

  it('is complete only once the thread start is loaded', () => {
    const events = [message('$r1', AGENT, '0.01')];
    const options = { isTrustedSender };

    expect(summarizeThreadConversationCost(events, { ...options, history: loaded })?.complete).toBe(
      true
    );
    [
      { ...loaded, sdkLoaded: false },
      { ...loaded, canPaginateBack: true },
      { ...loaded, hasMoreCachedBack: true },
    ].forEach((history) => {
      expect(summarizeThreadConversationCost(events, { ...options, history })?.complete).toBe(
        false
      );
    });
  });
});

describe('summarizeLoadedThreadCost', () => {
  const ROOM_ID = '!room:example.org';
  const inThread = (event: MatrixEvent) =>
    new MatrixEvent({
      ...event.event,
      content: {
        ...event.getContent(),
        'm.relates_to': { rel_type: RelationType.Thread, event_id: '$root' },
      },
    });
  let previousThreadSupport: FeatureSupport;

  beforeEach(() => {
    previousThreadSupport = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
  });

  afterEach(() => {
    Thread.hasServerSideSupport = previousThreadSupport;
    vi.restoreAllMocks();
  });

  const setup = async (replies: MatrixEvent[], { fetched = false } = {}) => {
    const mx = createClient({ baseUrl: 'https://example.org', userId: PERSON });
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const root = message('$root', PERSON);
    // The root's own request answers with the root, every page with no event.
    vi.spyOn(mx.http, 'authedRequest').mockImplementation(async (_method, path) =>
      path.includes('/event/') ? root.event : { chunk: [] }
    );
    const room = new Room(ROOM_ID, mx, PERSON);
    mx.store.storeRoom(room);
    room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
    const thread = room.createThread('$root', root, [], false);
    if (fetched) await thread.initialize();
    thread.addEvents(replies.map(inThread), false);
    await vi.waitFor(() => expect(thread.events.length).toBeGreaterThanOrEqual(replies.length));
    return thread;
  };

  it("sums the agents' priced replies the thread holds, as a lower bound until it is fetched", async () => {
    const thread = await setup([
      message('$r1', AGENT, '0.25'),
      message('$fake', PERSON, '9'),
      message('$r2', AGENT, '1'),
    ]);

    const cost = summarizeLoadedThreadCost(thread, PERSON);

    expect(cost?.replies).toEqual([
      { eventId: '$r1', usd: 0.25 },
      { eventId: '$r2', usd: 1 },
    ]);
    expect(cost?.complete).toBe(false);
  });

  it('is complete once the thread is fetched with no older page', async () => {
    const thread = await setup([message('$r1', AGENT, '0.25')], { fetched: true });

    expect(summarizeLoadedThreadCost(thread, PERSON)?.complete).toBe(true);
  });

  // An older segment the SDK holds before the live one, as a jump or a sync gap leaves it.
  const linkOlderSegment = (thread: Thread, events: MatrixEvent[], backToken: string | null) => {
    const timelineSet = thread.getUnfilteredTimelineSet();
    const live = timelineSet.getLiveTimeline();
    const older = timelineSet.addTimeline();
    events.forEach((event) =>
      timelineSet.addEventToTimeline(event, older, { toStartOfTimeline: false, addToState: false })
    );
    older.setPaginationToken(backToken, Direction.Backward);
    older.setNeighbouringTimeline(live, Direction.Forward);
    live.setNeighbouringTimeline(older, Direction.Backward);
  };

  it('sums the replies of older linked segments, as a lower bound while the oldest pages back', async () => {
    const thread = await setup([message('$new', AGENT, '1')]);
    thread.initialEventsFetched = true;
    linkOlderSegment(thread, [inThread(message('$old', AGENT, '2'))], 'older');

    const cost = summarizeLoadedThreadCost(thread, PERSON);

    expect(cost?.byEventId.get('$new')).toEqual({ usd: 3, replyCount: 2, hasUnknownCost: false });
    expect(cost?.complete).toBe(false);
  });

  it('is complete once the oldest linked segment starts at the root', async () => {
    const thread = await setup([message('$new', AGENT, '1')]);
    thread.initialEventsFetched = true;
    linkOlderSegment(thread, [thread.rootEvent!, inThread(message('$old', AGENT, '2'))], null);

    const cost = summarizeLoadedThreadCost(thread, PERSON);

    expect(cost?.byEventId.get('$new')?.usd).toBe(3);
    expect(cost?.complete).toBe(true);
  });

  it('is a lower bound when the first page was marked fetched but never reached the root', async () => {
    // A standalone root's thread is marked fetched before its first page loads, and stays so when
    // that page fails; a reply /sync brings is then all it holds.
    const thread = await setup([message('$r1', AGENT, '0.25')]);
    thread.initialEventsFetched = true;

    expect(summarizeLoadedThreadCost(thread, PERSON)?.complete).toBe(false);
  });

  it('is undefined when no reply is priced', async () => {
    const thread = await setup([message('$r1', AGENT)]);

    expect(summarizeLoadedThreadCost(thread, PERSON)).toBeUndefined();
  });
});
