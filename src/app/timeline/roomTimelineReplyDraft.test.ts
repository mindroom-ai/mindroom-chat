import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { getEditedEvent } from '../matrix/room';
import { buildRoomTimelineReplyDraft } from './roomTimelineReplyDraft';

vi.mock('../matrix/room', () => ({
  getEditedEvent: vi.fn(),
}));

const event = ({
  content,
  sender = '@sender:server',
  threadRootId,
  wireContent = {},
}: {
  content: Record<string, unknown>;
  sender?: string | undefined;
  threadRootId?: string;
  wireContent?: Record<string, unknown>;
}) =>
  ({
    getType: () => 'm.room.message',
    getContent: () => content,
    isRedacted: () => false,
    getSender: () => sender,
    getWireContent: () => wireContent,
    threadRootId,
  }) as unknown as MatrixEvent;

const roomWithEvent = (replyEvent: MatrixEvent | undefined) =>
  ({
    findEventById: vi.fn(() => replyEvent),
    getUnfilteredTimelineSet: vi.fn(() => ({})),
  }) as unknown as Room;

describe('buildRoomTimelineReplyDraft', () => {
  beforeEach(() => {
    vi.mocked(getEditedEvent).mockReset();
    vi.mocked(getEditedEvent).mockReturnValue(undefined);
  });

  it('builds a reply draft from the original message content', () => {
    const relation = { event_id: '$root', rel_type: 'm.thread' };
    const replyEvent = event({
      content: { body: 'hello', formatted_body: '<b>hello</b>' },
      wireContent: { 'm.relates_to': relation },
    });

    expect(buildRoomTimelineReplyDraft(roomWithEvent(replyEvent), '$reply', false)).toEqual({
      draft: {
        userId: '@sender:server',
        eventId: '$reply',
        body: 'hello',
        formattedBody: '<b>hello</b>',
        relation,
      },
      threadRootId: '$reply',
    });
  });

  it('uses edited message content when an edit exists', () => {
    const replyEvent = event({ content: { body: 'old' } });
    vi.mocked(getEditedEvent).mockReturnValue(
      event({
        content: {
          'm.new_content': {
            body: 'edited',
            formatted_body: '<strong>edited</strong>',
          },
        },
      })
    );

    expect(
      buildRoomTimelineReplyDraft(roomWithEvent(replyEvent), '$reply', false)?.draft
    ).toMatchObject({
      body: 'edited',
      formattedBody: '<strong>edited</strong>',
    });
  });

  it('previews a canvas by its title, not the fallback for other clients', () => {
    const replyEvent = event({
      content: {
        msgtype: 'm.notice',
        body: 'Interactive panel: Pick a time. Open it in MindRoom Chat to respond.',
        'io.mindroom.ui_action': {
          version: 1,
          action: 'show_canvas',
          canvas: { title: 'Pick a time', html: '<p></p>' },
        },
      },
    });

    expect(
      buildRoomTimelineReplyDraft(roomWithEvent(replyEvent), '$canvas', false)?.draft
    ).toMatchObject({
      body: 'Interactive panel: Pick a time. Open it in MindRoom Chat to respond.',
      previewText: 'Pick a time',
    });
  });

  it('previews a marked approval by status and tool, but keeps the full quote', () => {
    const body = 'Approval required for check_status. React with ✅ to approve.';
    const formattedBody =
      '<p>Approval required for <code>check_status</code>. React with ✅ to approve.</p>';
    const content = {
      msgtype: 'm.notice',
      'io.mindroom.tool_approval': true,
      approval_id: 'status-check',
      tool_name: 'check_status',
      agent_name: 'helper',
      arguments: {},
      status: 'pending',
      requested_at: '2026-09-12T12:00:00Z',
      expires_at: '2026-09-12T12:30:00Z',
      body,
      formatted_body: formattedBody,
    };
    const room = roomWithEvent(event({ content }));
    const draft = () => buildRoomTimelineReplyDraft(room, '$card', false)?.draft;
    expect(draft()).toMatchObject({
      body,
      formattedBody,
      previewText: '🔒 Approval required: check_status',
    });

    const approved = {
      ...content,
      status: 'approved',
      body: 'Approved.',
      formatted_body: '<p>Approved.</p>',
    };
    vi.mocked(getEditedEvent).mockReturnValue(event({ content: { 'm.new_content': approved } }));
    expect(draft()).toMatchObject({
      body: approved.body,
      formattedBody: approved.formatted_body,
      previewText: 'Approved: check_status',
    });
  });

  it('builds the thread relation when starting a thread from a normal message', () => {
    const replyEvent = event({ content: { body: 'root' } });

    expect(buildRoomTimelineReplyDraft(roomWithEvent(replyEvent), '$root', true)).toEqual({
      draft: {
        userId: '@sender:server',
        eventId: '$root',
        body: 'root',
        formattedBody: undefined,
        relation: {
          event_id: '$root',
          rel_type: 'm.thread',
        },
      },
      threadRootId: '$root',
    });
  });

  it('does not create a draft for missing events or non-text bodies', () => {
    expect(buildRoomTimelineReplyDraft(roomWithEvent(undefined), '$missing', false)).toBe(
      undefined
    );
    expect(
      buildRoomTimelineReplyDraft(
        roomWithEvent(event({ content: { body: { object: true } } })),
        '$reply',
        false
      )
    ).toBe(undefined);
  });
});
