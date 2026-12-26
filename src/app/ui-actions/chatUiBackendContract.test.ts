import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { describe, expect, it } from 'vitest';
import { sanitizeCustomHtml } from '../rich-text/sanitize';
import {
  getReplySlot,
  parseRenderedHtml,
  prepareAgentReplyDom,
} from '../messages/agent-run/replyDom';
import {
  indexCanvasPlacements,
  projectCanvasPlacements,
} from '../messages/canvas/inlineCanvasPlacement';
import {
  chatUiActionToDestination,
  readChatUiAction,
  type ChatUiCanvas,
  type ChatUiSettingsSection,
} from '../matrix/protocol/chatUiProtocol';
import { resolveDestination } from '../destinations/destinationRegistry';
import anchored from './__fixtures__/inline-canvas-placement-v1.json';

type ContractEvent = {
  event_id: string;
  room_id: string;
  sender: string;
  type: string;
  origin_server_ts: number;
  content: Record<string, unknown>;
};

type ContractFixture = {
  version: number;
  viewer_id: string;
  room_id: string;
  cases: Array<{ id: string; event: ContractEvent; replacement?: ContractEvent }>;
};

type ExpectedAction =
  | { action: 'show_computer' }
  | { action: 'open_settings'; section: ChatUiSettingsSection }
  | { action: 'open_panel'; panel: 'members' }
  | { action: 'open_destination'; destination: string; params?: Record<string, string> }
  | { action: 'show_canvas'; canvas: ChatUiCanvas; shareState?: true; inline?: true };

const fixturePath =
  process.env.CHAT_UI_CONTRACT_FIXTURE ??
  fileURLToPath(new URL('./__fixtures__/chatUiBackendContract.json', import.meta.url));
const contract = JSON.parse(readFileSync(fixturePath, 'utf8')) as ContractFixture;

const SETTINGS_SECTIONS = [
  'general',
  'account',
  'notifications',
  'devices',
  'emojis-stickers',
  'developer',
  'about',
] as const;

const destinationCases = {
  'settings/notifications': { setting: 'notificationSound' },
  'settings/appearance': { setting: 'messageSpacing' },
  'connections/models': undefined,
  'connections/agents': { agent: 'researcher' },
  'page/usage': undefined,
  'room/settings/mindroom': { setting: 'model' },
  'room/dialog/triggers': undefined,
  'room/panel/plugin/example-plugin/inspector': undefined,
  'page/plugin/example-plugin/reports': undefined,
} as const;
const supportsDestinations = contract.cases.some(({ id }) => id.includes('/open_ui/'));

const expectedCases = new Map<string, ExpectedAction>();
(['thread', 'room'] as const).forEach((scope) => {
  // The canonical panel API keeps the existing Computer wire action for compatibility.
  expectedCases.set(`${scope}/open_panel/computer`, { action: 'show_computer' });
  SETTINGS_SECTIONS.forEach((section) => {
    expectedCases.set(`${scope}/open_settings/${section}`, { action: 'open_settings', section });
  });
  if (supportsDestinations) {
    expectedCases.set(`${scope}/open_settings/privacy`, {
      action: 'open_settings',
      section: 'devices',
    });
    Object.entries(destinationCases).forEach(([destination, params]) => {
      expectedCases.set(`${scope}/open_ui/${destination}`, {
        action: 'open_destination',
        destination,
        ...(params && { params }),
      });
    });
  }
  expectedCases.set(`${scope}/open_panel/members`, { action: 'open_panel', panel: 'members' });
  expectedCases.set(`${scope}/show_canvas`, {
    action: 'show_canvas',
    canvas: {
      title: 'Choose a plan',
      html: '<form data-mindroom-label="Plan chosen"><label><input type="radio" name="plan" value="pro" checked> Pro</label><button>Choose</button></form>',
    },
  });
  expectedCases.set(`${scope}/show_canvas/document`, {
    action: 'show_canvas',
    canvas: {
      title: 'Choose a plan',
      document: { mxcUrl: 'mxc://localhost/canvas-document', size: 40_013 },
    },
  });
  expectedCases.set(`${scope}/show_canvas/update`, {
    action: 'show_canvas',
    canvas: {
      title: 'Choose a plan',
      html: '<form data-mindroom-label="Seats chosen"><input name="seats" value="3"><button>Continue</button></form>',
    },
  });
  // A canvas that shares its state keeps sharing through its updates.
  expectedCases.set(`${scope}/show_canvas/shared`, {
    action: 'show_canvas',
    canvas: {
      title: 'Choose a plan',
      html: '<form data-mindroom-label="Seats chosen"><input name="seats" value="3"><button>Continue</button></form>',
    },
    shareState: true,
  });
  // An inline canvas stays inline through its updates.
  expectedCases.set(`${scope}/show_canvas/inline`, {
    action: 'show_canvas',
    canvas: {
      title: 'Choose a plan',
      html: '<form data-mindroom-label="Seats chosen"><input name="seats" value="3"><button>Continue</button></form>',
    },
    inline: true,
  });
  // A page preview: shown inline, exactly as written, at a desktop viewport, with libraries Chat serves.
  expectedCases.set(`${scope}/show_canvas/page`, {
    action: 'show_canvas',
    canvas: {
      title: 'Choose a plan',
      html: '<form data-mindroom-label="Plan chosen"><label><input type="radio" name="plan" value="pro" checked> Pro</label><button>Choose</button></form>',
      raw: true,
      width: 1440,
      libraries: ['chartjs', 'katex'],
    },
    inline: true,
  });
});

const contractRoom = (roomId: string, viewerId: string, others: readonly string[]) => {
  const mx = new MatrixClient({ baseUrl: 'https://localhost', userId: viewerId });
  const room = new Room(roomId, mx, viewerId);
  for (const userId of new Set([viewerId, ...others])) {
    room.currentState.setStateEvents([
      new MatrixEvent({
        event_id: `$member-${userId}`,
        room_id: roomId,
        sender: userId,
        type: 'm.room.member',
        state_key: userId,
        content: { membership: 'join' },
      }),
    ]);
  }
  return room;
};

// A member the backend's agent did not answer.
const otherMemberId = '@bob:localhost';
const room = contractRoom(contract.room_id, contract.viewer_id, [
  otherMemberId,
  ...contract.cases.map(({ event }) => event.sender),
]);

describe('MindRoom backend Chat UI wire contract', () => {
  it('contains every supported action in room and thread scope', () => {
    expect(contract.version).toBe(1);
    expect(new Set(contract.cases.map(({ id }) => id))).toEqual(new Set(expectedCases.keys()));
  });

  it.each(contract.cases)(
    'parses the real backend notice for $id',
    ({ id, event, replacement }) => {
      const expected = expectedCases.get(id);
      expect(expected).toBeDefined();
      if (expected?.action === 'open_destination') {
        expect(event.content.body).toEqual(expect.any(String));
        expect(String(event.content.body).trim()).not.toBe('');
        expect(resolveDestination(expected.destination, expected.params)).toMatchObject({
          ok: true,
        });
      }
      const matrixEvent = new MatrixEvent(event);
      // A backend canvas update must be accepted as an edit of the original request.
      if (replacement) matrixEvent.makeReplaced(new MatrixEvent(replacement));
      const action = readChatUiAction(matrixEvent, contract.viewer_id, room);
      expect(action).toEqual({
        eventId: event.event_id,
        agentUserId: event.sender,
        threadId: id.startsWith('thread/') ? '$thread' : undefined,
        ...expected,
        ...(expected?.action === 'show_canvas'
          ? {
              event: matrixEvent,
              revisionEventId: replacement?.event_id ?? event.event_id,
              requesterId: contract.viewer_id,
            }
          : {}),
      });
      expect(action).toBeDefined();
      const intent = chatUiActionToDestination(action!, room.roomId);
      expect(intent).toMatchObject({ initiator: 'agent', senderAgentUserId: event.sender });
      expect(resolveDestination(intent.destination, intent.params)).toMatchObject({ ok: true });
      if (action?.action === 'show_canvas') {
        expect(intent).toMatchObject({
          destination: 'room/panel/canvas',
          params: { eventId: event.event_id },
          canvasEvent: matrixEvent,
        });
      }
    }
  );

  it.each(contract.cases)(
    'opens $id for another joined member only when it is a canvas',
    ({ id, event, replacement }) => {
      const matrixEvent = new MatrixEvent(event);
      if (replacement) matrixEvent.makeReplaced(new MatrixEvent(replacement));
      const action = readChatUiAction(matrixEvent, otherMemberId, room);
      if (expectedCases.get(id)?.action === 'show_canvas') {
        // The update still applies: it is held against the request's own requester.
        expect(action).toMatchObject({
          action: 'show_canvas',
          requesterId: contract.viewer_id,
          revisionEventId: replacement?.event_id ?? event.event_id,
        });
      } else {
        expect(action).toBeUndefined();
      }
    }
  );
});

describe('MindRoom backend inline Canvas placement fixture', () => {
  it('projects the backend Markdown link in the bound collected reply and never parks it', () => {
    const { requester_id: viewerId } = anchored.event.content['io.mindroom.ui_action'];
    const room = contractRoom(anchored.event.room_id, viewerId, [anchored.event.sender]);
    const notice = new MatrixEvent(anchored.event);
    const binding = {
      action: 'show_canvas',
      inline: true,
      replyId: '0123456789abcdef0123456789abcdef',
      requesterId: viewerId,
      threadId: '$thread',
    };
    expect(readChatUiAction(notice, viewerId, room)).toMatchObject({
      ...binding,
      revisionEventId: anchored.event.event_id,
      canvas: { title: 'Choose a plan', html: expect.stringContaining('Plan chosen') },
    });
    notice.makeReplaced(new MatrixEvent(anchored.replacement));
    expect(readChatUiAction(notice, viewerId, room)).toMatchObject({
      ...binding,
      revisionEventId: anchored.replacement.event_id,
      canvas: { title: 'Choose a plan', html: expect.stringContaining('Seats chosen') },
    });
    const reply = new MatrixEvent(anchored.reply);
    const projection = projectCanvasPlacements({
      index: indexCanvasPlacements([reply, notice], room.roomId),
      room,
      viewerId,
      activeRuns: [{ agentId: notice.getSender() ?? '', threadId: notice.threadRootId ?? null }],
      ignored: new Set(),
      revealed: new Set(),
      blocked: () => false,
      timelineSetFor: () => room.getUnfilteredTimelineSet(),
    });
    expect(projection.parked.size).toBe(0);
    expect(reply.getContent().body).toContain(`\n\n${anchored.place}\n\n`);
    const canvases = projection.byReply.get(anchored.reply.event_id);
    if (!canvases) throw new Error('Missing Canvas projection');
    expect(canvases.get(anchored.event.event_id)).toBe(notice);
    const plan = prepareAgentReplyDom({
      canonicalDom: parseRenderedHtml(
        sanitizeCustomHtml(String(reply.getContent().formatted_body)),
        {}
      ),
      runErrorEnabled: false,
      canvases: { roomId: room.roomId, ids: canvases },
    });
    expect(plan.nodes.flatMap((node) => getReplySlot(node) ?? [])).toEqual([
      { kind: 'canvas', eventId: anchored.event.event_id, label: 'Canvas: Choose a plan' },
    ]);
  });
});
