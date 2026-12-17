// @vitest-environment jsdom
import { act } from 'react';
import { EventEmitter } from 'node:events';
import { createRoot, type Root } from 'react-dom/client';
import {
  ClientEvent,
  createClient,
  MatrixEvent,
  EventType,
  MsgType,
  RelationType,
  type IEventWithRoomId,
  type MatrixClient,
  Room,
} from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { ClientConfigProvider } from '../config/useClientConfig';
import { keepSyncedEdits } from '../matrix/client/syncedEdits';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { registerTrustClient, setKnownMindroomAgents } from '../matrix/protocol/agentTrustStore';
import { trustAgentsOfViewer } from '../matrix/protocol/untrustedContent';
import { makeHighlightRegex } from './highlightRegex';
import { SearchResultBody } from './SearchResultBody';

vi.mock('./SearchResultBody.css', () => ({ SearchMatch: 'search-match' }));
vi.mock('../matrix/hooks/useMediaAuthentication', () => ({ useMediaAuthentication: () => false }));
vi.mock('../messages/useMentionClickHandler', () => ({
  useMentionClickHandler: () => vi.fn(),
}));

const VIEWER = '@reader:example.org';
const AGENT = '@mindroom_dev:example.org';
const ROOM_ID = '!room:example.org';

describe('SearchResultBody', () => {
  let container: HTMLDivElement;
  let root: Root;

  const room = {
    roomId: ROOM_ID,
    getMyMembership: () => 'join',
    currentState: { maySendEvent: () => true },
    getMember: () => ({
      name: 'DevAgent',
      rawDisplayName: 'DevAgent',
      membership: 'join',
      getMxcAvatarUrl: () => undefined,
    }),
    getMembers: () => [],
    loadMembersIfNeeded: async () => {},
    getThread: () => undefined,
    getLiveTimeline: () => ({ getEvents: () => [] }),
  } as unknown as Room;
  const mx = Object.assign(new EventEmitter(), {
    getUserId: () => VIEWER,
    getRoom: (id: string) => (id === ROOM_ID ? room : null),
    makeTxnId: () => 'txn-1',
    sendMessage: vi.fn(),
  }) as unknown as MatrixClient;

  const renderHit = (
    event: IEventWithRoomId,
    highlights: string[] = [],
    actualRoom = room,
    client = mx
  ) => {
    act(() => {
      root.render(
        <ClientConfigProvider value={{}}>
          <MatrixClientProvider value={client}>
            <SearchResultBody
              room={actualRoom}
              item={{
                event,
                context: { events_before: [], events_after: [], profile_info: {} },
                rank: 1,
              }}
              highlights={highlights}
              highlightRegex={makeHighlightRegex(highlights)}
            />
          </MatrixClientProvider>
        </ClientConfigProvider>
      );
    });
  };

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    trustAgentsOfViewer(VIEWER);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const questionCard = () => container.querySelector<HTMLElement>('[data-question-card]');

  it.each(['io.mindroom.interactive_answer', 'm.reaction'])(
    'standalone search edit resolves a %s on the original',
    async (type) => {
      const client = createClient({ baseUrl: 'https://example.org', userId: VIEWER });
      const actualRoom = new Room(ROOM_ID, client, VIEWER);
      client.store.storeRoom(actualRoom);
      const prompt = {
        body: 'Should I merge?',
        msgtype: MsgType.Text,
        'io.mindroom.interactive': {
          question_text: 'Should I merge?',
          options: { '✅': 'yes', '❌': 'no', '1': 'yes', '2': 'no' },
          option_labels: { '✅': 'Yes', '❌': 'No', '1': 'Yes', '2': 'No' },
        },
      };
      const original: IEventWithRoomId = {
        event_id: '$q',
        room_id: ROOM_ID,
        type: EventType.RoomMessage,
        sender: AGENT,
        origin_server_ts: 1,
        unsigned: {},
        content: prompt,
      };
      const revision: IEventWithRoomId = {
        ...original,
        event_id: '$q-edit',
        origin_server_ts: 2,
        content: {
          body: '* Should I merge?',
          msgtype: MsgType.Text,
          'm.new_content': prompt,
          'm.relates_to': { rel_type: RelationType.Replace, event_id: '$q' },
        },
      };
      const reaction = type === 'm.reaction';
      await actualRoom.addLiveEvents(
        [
          new MatrixEvent(original),
          new MatrixEvent({
            ...original,
            event_id: '$answered',
            sender: reaction ? VIEWER : AGENT,
            type,
            origin_server_ts: 3,
            content: reaction
              ? { 'm.relates_to': { rel_type: RelationType.Annotation, event_id: '$q', key: '✅' } }
              : {
                  version: 1,
                  'm.relates_to': { rel_type: RelationType.Reference, event_id: '$q' },
                  revision_event_id: '$q-edit',
                  selection_key: '1',
                  answerer_user_id: VIEWER,
                  'io.mindroom.suppress_push': true,
                },
          }),
        ],
        { addToState: false }
      );
      renderHit(revision, [], actualRoom, client);
      expect(questionCard()?.dataset.questionCard).toBe('answered');
      const chosen = questionCard()?.querySelector<HTMLButtonElement>('[aria-expanded="false"]');
      expect(chosen?.disabled).toBe(false);
      const send = vi.spyOn(client, 'sendEvent');
      act(() => chosen?.click());
      expect(chosen?.getAttribute('aria-expanded')).toBe('true');
      expect(questionCard()?.textContent).toContain('No');
      expect(send).not.toHaveBeenCalled();
    }
  );

  it.each(['original', 'bundled', 'bundled edit redaction', 'standalone', 'detached'])(
    'keeps the %s question hit bound to its displayed revision without sending',
    async (kind) => {
      const client = createClient({ baseUrl: 'https://example.org', userId: VIEWER });
      const actualRoom = new Room(ROOM_ID, client, VIEWER);
      client.store.storeRoom(actualRoom);
      onTestFinished(keepSyncedEdits(client));
      const prompt = (color: string) => ({
        body: 'Which color?',
        msgtype: MsgType.Text,
        'io.mindroom.interactive': {
          question_text: 'Which color?',
          options: { '🟢': 'Green', '1': 'Green', '🎨': color, '2': color },
        },
      });
      const original: IEventWithRoomId = {
        event_id: '$colors',
        room_id: ROOM_ID,
        type: EventType.RoomMessage,
        sender: AGENT,
        origin_server_ts: 1,
        unsigned: {},
        content: prompt(kind === 'original' ? 'Blue' : 'Red'),
      };
      const edit = (id: string, ts: number, color: string): IEventWithRoomId => ({
        ...original,
        event_id: id,
        origin_server_ts: ts,
        content: {
          body: '* Which color?',
          msgtype: MsgType.Text,
          'm.new_content': prompt(color),
          'm.relates_to': { rel_type: RelationType.Replace, event_id: original.event_id },
        },
      });
      const blueEdit = edit('$blue', 2, 'Blue');
      const hitWithBundle = { ...original, unsigned: { 'm.relations': { 'm.replace': blueEdit } } };
      const later = new MatrixEvent(edit('$yellow', 3, 'Yellow'));
      const receipt = (revision: string, target = original.event_id) =>
        new MatrixEvent({
          ...original,
          event_id: `$answer-${target}-${revision}`,
          type: 'io.mindroom.interactive_answer',
          origin_server_ts: 4,
          content: {
            version: 1,
            'm.relates_to': { rel_type: RelationType.Reference, event_id: target },
            revision_event_id: revision,
            selection_key: '2',
            answerer_user_id: VIEWER,
            'io.mindroom.suppress_push': true,
          },
        });
      const detached = kind === 'detached';
      if (detached) {
        const known = receipt('$blue');
        await actualRoom.addLiveEvents([known], { addToState: false, fromCache: true });
        expect(actualRoom.findEventById('$colors')).toBeUndefined();
        expect(actualRoom.relations.getAllChildEventsForEvent('$colors')).toContain(known);
      } else {
        await actualRoom.addLiveEvents(
          [
            new MatrixEvent(
              kind === 'bundled edit redaction' ? structuredClone(hitWithBundle) : original
            ),
            later,
            ...(kind === 'standalone' ? [] : [receipt('$yellow')]),
          ],
          { addToState: false }
        );
        client.emit(ClientEvent.Event, later);
      }
      const send = vi.spyOn(client, 'sendEvent').mockResolvedValue({ event_id: '$stale-click' });
      const hit =
        kind === 'original' ? original : kind.startsWith('bundled') ? hitWithBundle : blueEdit;
      renderHit(hit, [], actualRoom, client);
      const choices = Array.from(questionCard()?.querySelectorAll('button') ?? []);
      expect(choices).toHaveLength(2);
      const choice = choices.find((button) => button.textContent?.includes('Blue'));
      expect(choice).toBeDefined();
      await act(async () => choice?.click());
      expect(send).not.toHaveBeenCalled();
      expect(choices.every((button) => button.disabled)).toBe(true);
      expect(questionCard()?.textContent).not.toMatch(/Waiting for you|You chose/);
      if (detached) {
        // The replacement ID is not another logical question, even with a reference to it.
        await actualRoom.addLiveEvents([receipt('$blue', '$blue')], {
          addToState: false,
          fromCache: true,
        });
        renderHit(blueEdit, [], actualRoom, client);
        expect(questionCard()?.textContent).not.toContain('You chose');
        return;
      }

      await act(async () =>
        actualRoom.addLiveEvents([receipt(kind === 'original' ? '$colors' : '$blue')], {
          addToState: false,
        })
      );
      expect(questionCard()?.dataset.questionCard).toBe('answered');
      expect(questionCard()?.textContent).toContain('BlueYou chose');
      if (kind.startsWith('bundled')) {
        const redacts = kind === 'bundled' ? original.event_id : blueEdit.event_id;
        await act(async () =>
          actualRoom.addLiveEvents(
            [
              new MatrixEvent({
                ...original,
                event_id: '$redaction',
                origin_server_ts: 5,
                type: EventType.RoomRedaction,
                redacts,
                content: {},
              }),
            ],
            { addToState: false }
          )
        );
        expect(
          actualRoom.findEventById(redacts)?.isRedacted() ||
            actualRoom.redactedBundledEdits.has(redacts)
        ).toBe(true);
        expect.soft(questionCard()?.textContent).not.toMatch(/Answered|You chose/);
        renderHit(hit, [], actualRoom, client);
        expect(questionCard()?.textContent).not.toMatch(/Answered|You chose/);
      }
    }
  );

  it('refreshes an already displayed transcript when discovery grants and revokes trust', () => {
    const sender = '@scribe:example.org';
    const dispose = registerTrustClient(mx);
    try {
      renderHit(
        {
          type: EventType.RoomMessage,
          room_id: ROOM_ID,
          event_id: '$call-search-hit',
          sender,
          origin_server_ts: 2000,
          unsigned: {},
          content: {
            msgtype: MsgType.Text,
            body: 'Call ended. '.repeat(500),
            'io.mindroom.call_transcript': {
              duration_seconds: 60,
              turns: [{ sender, text: 'A recorded turn' }],
            },
          },
        },
        ['recorded']
      );
      expect(container.textContent).not.toContain('A recorded turn');
      act(() => setKnownMindroomAgents(VIEWER, new Set([sender])));
      expect(container.textContent).toContain('A recorded turn');
      act(() => setKnownMindroomAgents(VIEWER, new Set()));
      expect(container.textContent).not.toContain('A recorded turn');
    } finally {
      act(dispose);
    }
  });

  it('keeps fallback error text intact without RunErrorCard or Retry on m.replace search hits with no highlights', () => {
    const fallbackErrorText =
      "⏱️ Rate limit reached — Neon hit OpenRouter's rate limit after automatic retries.";
    const event: IEventWithRoomId = {
      type: EventType.RoomMessage,
      room_id: ROOM_ID,
      event_id: '$edit-hit',
      sender: AGENT,
      origin_server_ts: 2000,
      unsigned: {},
      content: {
        msgtype: MsgType.Text,
        body: `* ${fallbackErrorText}`,
        'm.relates_to': {
          rel_type: RelationType.Replace,
          event_id: '$original-reply',
        },
        'm.new_content': {
          msgtype: MsgType.Text,
          body: `**[Response interrupted by service restart]**\n\n${fallbackErrorText}`,
          format: 'org.matrix.custom.html',
          formatted_body:
            '<p><strong>[Response interrupted by service restart]</strong></p>' +
            `<p>${fallbackErrorText}</p>`,
          'io.mindroom.stream_status': 'error',
          'io.mindroom.ai_run': {
            version: 1,
            status: 'error',
            error: {
              kind: 'rate_limited',
              title: 'Rate limit reached',
              summary: "Neon hit OpenRouter's rate limit after automatic retries.",
              status_code: 429,
              provider: 'OpenRouter',
              retryable: true,
              action: 'retry',
            },
          },
        },
      },
    };

    renderHit(event);

    expect(container.querySelector('[data-run-error-card]')).toBeNull();
    expect(container.querySelector('[data-restart-seam]')).toBeNull();
    expect(
      [...container.querySelectorAll('button')].some((btn) => btn.textContent?.includes('Retry'))
    ).toBe(false);
    expect(container.textContent).toContain('[Response interrupted by service restart]');
    expect(container.textContent).toContain(fallbackErrorText);
  });

  it('highlights a steered reply in search without the timeline seam', () => {
    renderHit(
      {
        type: EventType.RoomMessage,
        room_id: ROOM_ID,
        event_id: '$steered-hit',
        sender: AGENT,
        origin_server_ts: 2000,
        unsigned: {},
        content: {
          msgtype: MsgType.Text,
          body: 'Partial answer.',
          format: 'org.matrix.custom.html',
          formatted_body: '<p>Partial <strong>answer</strong>.</p>',
          'io.mindroom.stream_status': 'completed',
          'io.mindroom.ai_run': { version: 1, status: 'completed', ended_for: 'steer' },
        },
      },
      ['answer']
    );

    expect(container.querySelector('strong > span')?.textContent).toBe('answer');
    expect(container.querySelector('[data-steered-seam]')).toBeNull();
  });
});
