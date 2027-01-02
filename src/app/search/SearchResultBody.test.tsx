// @vitest-environment jsdom
import { act } from 'react';
import { EventEmitter } from 'node:events';
import { createRoot, type Root } from 'react-dom/client';
import {
  EventType,
  MatrixEvent,
  MsgType,
  RelationType,
  type IEventWithRoomId,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientConfigProvider } from '../config/useClientConfig';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { registerTrustClient, setKnownMindroomAgents } from '../matrix/protocol/agentTrustStore';
import { trustAgentsOfViewer } from '../matrix/protocol/untrustedContent';
import * as customHtmlCss from '../rich-text/CustomHtml.css';
import { OpenDestinationLinkContext } from '../rich-text/messageDestinationLinks';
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

  const findEventById = vi.fn<Room['findEventById']>();
  const room = {
    findEventById,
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

  const openDestination = vi.fn();
  const renderHit = (event: IEventWithRoomId, highlights: string[] = []) => {
    act(() => {
      root.render(
        <ClientConfigProvider value={{}}>
          <MatrixClientProvider value={mx}>
            <OpenDestinationLinkContext value={{ open: openDestination }}>
              <SearchResultBody
                room={room}
                item={{
                  event,
                  context: { events_before: [], events_after: [], profile_info: {} },
                  rank: 1,
                }}
                highlights={highlights}
                highlightRegex={makeHighlightRegex(highlights)}
              />
            </OpenDestinationLinkContext>
          </MatrixClientProvider>
        </ClientConfigProvider>
      );
    });
  };

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    trustAgentsOfViewer(VIEWER);
    openDestination.mockClear();
    findEventById.mockReset();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it.each([false, true])(
    'opens a destination from an edited threaded hit (snippet: %s)',
    (snippet) => {
      const href = 'mindroom://ui/room/panel/members';
      const body = snippet ? `${href} ${'more text '.repeat(80)}` : href;
      const original: IEventWithRoomId = {
        type: EventType.RoomMessage,
        room_id: ROOM_ID,
        event_id: '$original-reply',
        sender: VIEWER,
        origin_server_ts: 1000,
        content: {
          msgtype: MsgType.Text,
          body: 'Original reply',
          'm.relates_to': { rel_type: RelationType.Thread, event_id: '$thread' },
        },
      };
      const originalReply = new MatrixEvent(original);
      findEventById.mockImplementation((id) =>
        id === original.event_id ? originalReply : undefined
      );
      renderHit({
        ...original,
        event_id: '$edited-reply',
        origin_server_ts: 2000,
        content: {
          msgtype: MsgType.Text,
          body: `* ${body}`,
          'm.relates_to': { rel_type: RelationType.Replace, event_id: original.event_id },
          'm.new_content': { msgtype: MsgType.Text, body },
        },
      });
      const link = container.querySelector<HTMLAnchorElement>(`a[href="${href}"]`);
      expect(link?.getAttribute('target')).toBeNull();
      expect(openDestination).not.toHaveBeenCalled();
      act(() => link?.click());
      expect(openDestination).toHaveBeenCalledExactlyOnceWith(href, {
        roomId: ROOM_ID,
        threadId: '$thread',
      });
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

  it('highlights formatted prose and code in a lightweight result', () => {
    const context = 'Previous notes. '.repeat(50);
    renderHit(
      {
        type: EventType.RoomMessage,
        room_id: ROOM_ID,
        event_id: '$lightweight-hit',
        sender: VIEWER,
        origin_server_ts: 1000,
        content: {
          msgtype: MsgType.Text,
          body: `${context} A formatted answer with example code.`,
          format: 'org.matrix.custom.html',
          formatted_body: `<p>${context} A <em>formatted</em> answer with <code>formatted code</code>.</p>`,
        },
      },
      ['formatted']
    );

    expect(container.querySelector(`em > .${customHtmlCss.highlightText}`)?.textContent).toBe(
      'formatted'
    );
    expect(container.querySelector(`code > .${customHtmlCss.highlightText}`)?.textContent).toBe(
      'formatted'
    );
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

    expect(container.querySelector(`strong > .${customHtmlCss.highlightText}`)?.textContent).toBe(
      'answer'
    );
    expect(container.querySelector('[data-steered-seam]')).toBeNull();
  });
});
