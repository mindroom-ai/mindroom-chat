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
      expect(
        container.querySelector<HTMLElement>('[data-question-card]')?.dataset.questionCard
      ).toBe('answered');
    }
  );

  it.each([false, true])(
    'matches answers to the revision shown by the hit (bundled: %s)',
    async (bundled) => {
      const client = createClient({ baseUrl: 'https://example.org', userId: VIEWER });
      const actualRoom = new Room(ROOM_ID, client, VIEWER);
      client.store.storeRoom(actualRoom);
      onTestFinished(keepSyncedEdits(client));
      const prompt = (color: string) => ({
        body: 'Which color?',
        msgtype: MsgType.Text,
        'io.mindroom.interactive': {
          question_text: 'Which color?',
          options: { '🎨': color, '2': color },
        },
      });
      const original: IEventWithRoomId = {
        event_id: '$colors',
        room_id: ROOM_ID,
        type: EventType.RoomMessage,
        sender: AGENT,
        origin_server_ts: 1,
        unsigned: {},
        content: prompt(bundled ? 'Red' : 'Blue'),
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
      const later = new MatrixEvent(edit('$yellow', 3, 'Yellow'));
      const receipt = (revision: string) =>
        new MatrixEvent({
          ...original,
          event_id: `$answer-${revision}`,
          type: 'io.mindroom.interactive_answer',
          origin_server_ts: 4,
          content: {
            version: 1,
            'm.relates_to': { rel_type: RelationType.Reference, event_id: original.event_id },
            revision_event_id: revision,
            selection_key: '2',
            answerer_user_id: VIEWER,
            'io.mindroom.suppress_push': true,
          },
        });
      await actualRoom.addLiveEvents([new MatrixEvent(original), later, receipt('$yellow')], {
        addToState: false,
      });
      client.emit(ClientEvent.Event, later);
      renderHit(
        bundled
          ? { ...original, unsigned: { 'm.relations': { 'm.replace': blueEdit } } }
          : original,
        [],
        actualRoom,
        client
      );
      const card = () => container.querySelector<HTMLElement>('[data-question-card]');
      expect(card()?.textContent).toContain('Blue');
      expect(card()?.dataset.questionCard).toBe('waiting');

      await act(async () =>
        actualRoom.addLiveEvents([receipt(bundled ? '$blue' : '$colors')], { addToState: false })
      );
      expect(card()?.dataset.questionCard).toBe('answered');
      expect(card()?.textContent).toContain('BlueYou chose');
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
