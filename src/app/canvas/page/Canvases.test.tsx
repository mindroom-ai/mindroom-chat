// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { waitFor } from '@testing-library/react';
import { IDBFactory } from 'fake-indexeddb';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MatrixEvent, RoomEvent, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSessionId } from '../../matrix/session/sessions';
import { setKnownMindroomAgents } from '../../matrix/protocol/agentTrustStore';
import { recordCanvasEvent } from '../canvasIndex';
import { listCanvases, recordCanvas, type CanvasListEntry } from '../canvasIndexStore';
import { saveCanvasState } from '../../messages/canvas/canvasStateStore';
import { PINNED_CANVASES_TYPE } from '../pinnedCanvases';
import { Canvases } from './Canvases';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const VIEWER = '@alice:example.org';
const HOMESERVER = 'https://example.org';
const SESSION = createSessionId(HOMESERVER, VIEWER);
const AGENT = '@mindroom_planner:example.org';

const mocks = vi.hoisted(() => ({
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the types do not check without it
  pins: undefined as unknown,
  navigateRoom: vi.fn(),
  navigateRoomThread: vi.fn(),
  setAccountData: vi.fn(),
  load: vi.fn(),
  requestOpen: vi.fn(),
  cancelOpen: vi.fn(),
  rooms: new Map<string, { membership: string; name: string }>(),
  pinEvents: new WeakMap<object, MatrixEvent>(),
  listeners: new Map<string, (event: MatrixEvent, room: { roomId: string }) => void>(),
}));

vi.mock('../../matrix/hooks/useMatrixClient', () => {
  // One client for the whole test, like the app's.
  const client = {
    getSafeUserId: () => VIEWER,
    getHomeserverUrl: () => HOMESERVER,
    setAccountData: mocks.setAccountData,
    on: mocks.listeners.set.bind(mocks.listeners),
    off: mocks.listeners.delete.bind(mocks.listeners),
    getAccountData: () => (mocks.pins ? { getContent: () => mocks.pins } : undefined),
    getRoom: (roomId: string) => {
      const room = mocks.rooms.get(roomId);
      return room
        ? {
            roomId,
            name: room.name,
            getMyMembership: () => room.membership,
            getMember: () => ({ rawDisplayName: 'Planner', membership: room.membership }),
          }
        : null;
    },
  };
  return { useMatrixClient: () => client };
});
vi.mock('../../matrix/hooks/useAccountData', () => ({
  // Like the real hook, the same account data event is returned until it changes.
  useAccountData: (type: string) => {
    const pins = mocks.pins as object | undefined;
    if (type !== PINNED_CANVASES_TYPE || !pins) return undefined;
    if (!mocks.pinEvents.has(pins)) {
      mocks.pinEvents.set(pins, { getContent: () => pins } as unknown as MatrixEvent);
    }
    return mocks.pinEvents.get(pins);
  },
}));
vi.mock('../../navigation/useRoomNavigate', () => ({
  useRoomNavigate: () => ({
    navigateRoom: mocks.navigateRoom,
    navigateRoomThread: mocks.navigateRoomThread,
  }),
}));
vi.mock('../../i18n/useAppLanguageCode', () => ({ useAppLanguageCode: () => 'en' }));
vi.mock('../../matrix/room', () => ({
  getMemberDisplayName: () => 'Planner',
}));
vi.mock('../canvasIndex', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../canvasIndex')>()),
  loadCanvasEvent: mocks.load,
}));
// The sidebar's thread names: the thread's summary, or its first message.
vi.mock('../../event-store/threads/recentThreadViewModel', () => ({
  useRecentThreadViewModel: (_room: unknown, threadId: string) => ({
    summaryText: `Summary of ${threadId}`,
  }),
}));
vi.mock('../useCanvasOpenRequest', () => ({
  requestCanvasOpen: mocks.requestOpen,
  cancelCanvasOpen: mocks.cancelOpen,
}));
vi.mock('../../ui/page/Page', () => {
  const Wrapper = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return { Page: Wrapper, PageHeader: Wrapper, PageContent: Wrapper };
});
vi.mock('../../ui/page/PageScroll', () => {
  const Wrapper = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return { PageScroll: Wrapper };
});
vi.mock('./Canvases.css', () => ({
  Note: 'Note',
  Empty: 'Empty',
  TableScroll: 'TableScroll',
  Table: 'Table',
  Link: 'Link',
}));
vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn }) };
});

const entry = (overrides: Partial<CanvasListEntry>): CanvasListEntry => ({
  canvasId: '$canvas',
  roomId: '!room:example.org',
  threadId: '$thread',
  agentUserId: AGENT,
  title: 'Plans',
  revisionId: '$canvas',
  createdTs: Date.UTC(2026, 9, 1, 9),
  updatedTs: Date.UTC(2026, 9, 1, 9),
  shared: false,
  ...overrides,
});

const pinRoom = '!other:example.org';
const pinnedEvent = (sender = AGENT) =>
  new MatrixEvent({
    type: 'm.room.message',
    event_id: '$elsewhere',
    room_id: pinRoom,
    sender,
    origin_server_ts: 1,
    content: {
      msgtype: 'm.notice',
      body: 'Canvas: Shared plan',
      'io.mindroom.ui_action': {
        version: 1,
        action: 'show_canvas',
        requester_id: VIEWER,
        agent_user_id: sender,
        room_id: pinRoom,
        thread_id: null,
        canvas: { title: 'Shared plan', html: '<p>Plan</p>' },
      },
    },
  });

let root: Root | undefined;
let container: HTMLDivElement;

const render = async () => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(<Canvases />));
  // The list is read from IndexedDB, a request per task. Wait for tasks, not time: on a loaded
  // machine a 20 ms timer fired before the list was read.
  await act(async () => {
    for (let task = 0; task < 50; task += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
    }
  });
};

const titles = () =>
  [...container.querySelectorAll('tbody tr')].map(
    (row) => row.querySelectorAll('td')[1]!.querySelector('button')?.textContent
  );

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  mocks.pins = undefined;
  mocks.rooms = new Map([
    ['!room:example.org', { membership: 'join', name: 'Planning' }],
    ['!other:example.org', { membership: 'join', name: 'Trips' }],
    ['!left:example.org', { membership: 'leave', name: 'Old' }],
  ]);
  [
    mocks.navigateRoom,
    mocks.navigateRoomThread,
    mocks.load,
    mocks.requestOpen,
    mocks.cancelOpen,
  ].forEach((mock) => mock.mockReset());
  mocks.setAccountData.mockReset().mockResolvedValue({});
  mocks.load.mockResolvedValue(undefined);
});

afterEach(() => {
  act(() => root?.unmount());
  setKnownMindroomAgents(VIEWER, new Set());
  container.remove();
});

describe('Canvases', () => {
  it('lists pinned canvases first, then the most recently updated, in joined rooms only', async () => {
    await recordCanvas(SESSION, entry({ canvasId: '$old', title: 'Old plan', updatedTs: 1 }));
    await recordCanvas(SESSION, entry({ canvasId: '$new', title: 'New plan', updatedTs: 3 }));
    await recordCanvas(
      SESSION,
      entry({ canvasId: '$pinned', title: 'Home', roomId: '!other:example.org', updatedTs: 2 })
    );
    await recordCanvas(
      SESSION,
      entry({ canvasId: '$gone', title: 'Gone', roomId: '!left:example.org', updatedTs: 4 })
    );
    mocks.pins = { canvases: [{ room_id: '!other:example.org', event_id: '$pinned' }] };
    await render();
    expect(titles()).toEqual(['Home', 'New plan', 'Old plan']);
    const pinned = container.querySelector('tbody tr button[aria-pressed]');
    expect(pinned?.getAttribute('aria-pressed')).toBe('true');
    expect(pinned?.getAttribute('aria-label')).toBe('Unpin Home');
  });

  it('shows the thread, room, agent, dates, sharing and saved values of a canvas', async () => {
    await recordCanvas(SESSION, entry({ shared: true }));
    await recordCanvas(SESSION, entry({ canvasId: '$main', title: 'Main', threadId: undefined }));
    await saveCanvasState(SESSION, '$canvas', { json: '{}' });
    await render();
    const cells = (title: string) =>
      [
        ...[...container.querySelectorAll('tbody tr')]
          .find((tr) => tr.textContent?.includes(title))!
          .querySelectorAll('td'),
      ].map((cell) => cell.textContent);
    expect(cells('Plans').slice(1)).toEqual([
      'PlansShared with agentHas your values',
      'Summary of $thread',
      'Planning',
      'Planner',
      expect.stringContaining('2026'),
      expect.stringContaining('2026'),
    ]);
    // A canvas shown in the room itself has no thread.
    expect(cells('Main')[2]).toBe('');
  });

  it("says nothing of sharing for another member's canvas, which shares only their values", async () => {
    await recordCanvas(SESSION, entry({ shared: true, requesterId: '@bob:example.org' }));
    await render();
    expect(container.querySelector('tbody tr')?.textContent).toContain('Plans');
    expect(container.textContent).not.toContain('Shared with agent');
  });

  it('opens a canvas in its thread, or just its thread or room', async () => {
    await recordCanvas(SESSION, entry({}));
    await recordCanvas(SESSION, entry({ canvasId: '$main', title: 'Main', threadId: undefined }));
    await render();
    // Coming back to the page abandons an open it asked for earlier.
    expect(mocks.cancelOpen).toHaveBeenCalledTimes(1);
    const row = (title: string) =>
      [...container.querySelectorAll('tbody tr')].find((tr) => tr.textContent?.includes(title))!;
    act(() =>
      (row('Plans').querySelectorAll('td')[1]!.querySelector('button') as HTMLElement).click()
    );
    expect(mocks.requestOpen).toHaveBeenCalledWith('!room:example.org', '$canvas');
    expect(mocks.navigateRoomThread).toHaveBeenCalledWith('!room:example.org', '$thread');
    act(() =>
      (row('Plans').querySelectorAll('td')[2]!.querySelector('button') as HTMLElement).click()
    );
    expect(mocks.requestOpen).toHaveBeenCalledTimes(1);
    expect(mocks.cancelOpen).toHaveBeenCalledTimes(2);
    expect(mocks.navigateRoomThread).toHaveBeenCalledTimes(2);
    expect(mocks.navigateRoomThread).toHaveBeenLastCalledWith('!room:example.org', '$thread');
    act(() =>
      (row('Plans').querySelectorAll('td')[3]!.querySelector('button') as HTMLElement).click()
    );
    expect(mocks.cancelOpen).toHaveBeenCalledTimes(3);
    expect(mocks.navigateRoom).toHaveBeenCalledWith('!room:example.org');
    act(() =>
      (row('Main').querySelectorAll('td')[1]!.querySelector('button') as HTMLElement).click()
    );
    expect(mocks.requestOpen).toHaveBeenLastCalledWith('!room:example.org', '$main');
    expect(mocks.navigateRoom).toHaveBeenCalledTimes(2);
  });

  it('shows a pin change at once and writes it as room and event IDs, one after another', async () => {
    await recordCanvas(SESSION, entry({}));
    mocks.pins = { canvases: [{ room_id: '!other:example.org', event_id: '$elsewhere' }] };
    // The SDK settles a write once it has echoed back; these wait until the test echoes them.
    let echo: () => void = () => undefined;
    mocks.setAccountData.mockImplementation(
      (_type: string, content: unknown) =>
        new Promise<void>((resolve) => {
          echo = () => {
            mocks.pins = content;
            resolve();
          };
        })
    );
    await render();
    const pin = () => container.querySelector('tbody tr button[aria-pressed]') as HTMLElement;
    act(() => pin().click());
    expect(pin().getAttribute('aria-pressed')).toBe('true');
    // Unpinned again before the pin echoed back.
    act(() => pin().click());
    expect(pin().getAttribute('aria-pressed')).toBe('false');
    await act(async () => undefined);
    expect(mocks.setAccountData).toHaveBeenCalledTimes(1);
    expect(mocks.setAccountData).toHaveBeenLastCalledWith(PINNED_CANVASES_TYPE, {
      canvases: [
        { room_id: '!other:example.org', event_id: '$elsewhere' },
        { room_id: '!room:example.org', event_id: '$canvas' },
      ],
    });
    await act(async () => echo());
    expect(mocks.setAccountData).toHaveBeenCalledTimes(2);
    expect(mocks.setAccountData).toHaveBeenLastCalledWith(PINNED_CANVASES_TYPE, {
      canvases: [{ room_id: '!other:example.org', event_id: '$elsewhere' }],
    });
    expect(pin().getAttribute('aria-pressed')).toBe('false');
    await act(async () => echo());
    expect(pin().getAttribute('aria-pressed')).toBe('false');
  });

  it('fetches and lists a canvas pinned on another device, once', async () => {
    mocks.load.mockResolvedValue(pinnedEvent());
    mocks.pins = {
      canvases: [
        { room_id: '!other:example.org', event_id: '$elsewhere' },
        { room_id: '!unknown:example.org', event_id: '$unjoined' },
      ],
    };
    await render();
    expect(mocks.load).toHaveBeenCalledTimes(1);
    expect(mocks.load.mock.calls[0]![2]).toBe('$elsewhere');
    await waitFor(() => expect(titles()).toEqual(['Shared plan']));
    await act(async () => recordCanvas(SESSION, entry({ canvasId: '$other-change' })));
    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 150);
      });
    });
    expect(mocks.load).toHaveBeenCalledTimes(1);
  });

  it('lists a remotely pinned custom-agent canvas that was fetched before discovery', async () => {
    const sender = '@planner:example.org';
    mocks.load.mockResolvedValue(pinnedEvent(sender));
    mocks.pins = { canvases: [{ room_id: pinRoom, event_id: '$elsewhere' }] };

    await render();
    expect(mocks.load).toHaveBeenCalledTimes(1);
    expect(await listCanvases(SESSION)).toEqual([]);

    act(() => setKnownMindroomAgents(VIEWER, new Set([sender])));
    await waitFor(() => expect(titles()).toEqual(['Shared plan']));
    expect(mocks.load).toHaveBeenCalledTimes(1);
  });

  it('does not revive a detached pin redacted before its sender becomes trusted', async () => {
    const sender = '@planner:example.org';
    mocks.load.mockResolvedValue(pinnedEvent(sender));
    mocks.pins = { canvases: [{ room_id: pinRoom, event_id: '$elsewhere' }] };
    await render();
    expect(mocks.load).toHaveBeenCalledTimes(1);
    const redaction = {
      type: 'm.room.redaction',
      event_id: '$redaction',
      room_id: pinRoom,
      redacts: '$elsewhere',
      sender: VIEWER,
      origin_server_ts: 2,
      content: {},
      unsigned: {},
    };
    mocks.load.mockResolvedValueOnce(
      new MatrixEvent({
        ...pinnedEvent(sender).event,
        content: {},
        unsigned: { redacted_because: redaction },
      })
    );
    await act(async () => {
      mocks.listeners.get(RoomEvent.Timeline)?.(new MatrixEvent(redaction), { roomId: pinRoom });
      setKnownMindroomAgents(VIEWER, new Set([sender]));
    });
    expect(mocks.load).toHaveBeenCalledTimes(2);
    expect(await listCanvases(SESSION)).toEqual([]);
    expect(titles()).toEqual([]);
  });

  it('refetches a detached canvas redacted while unpinned and does not index it after trust arrives', async () => {
    const sender = '@planner:example.org';
    const pins = { canvases: [{ room_id: pinRoom, event_id: '$elsewhere' }] };
    mocks.pins = pins;
    mocks.load.mockResolvedValue(pinnedEvent(sender));
    await render();
    expect(mocks.load).toHaveBeenCalledTimes(1);
    expect(await listCanvases(SESSION)).toEqual([]);

    mocks.pins = { canvases: [] };
    await act(async () => root!.render(<Canvases />));
    const redaction = {
      type: 'm.room.redaction',
      event_id: '$redaction',
      room_id: pinRoom,
      redacts: '$elsewhere',
      sender: VIEWER,
      origin_server_ts: 2,
      content: {},
      unsigned: {},
    };
    act(() =>
      mocks.listeners.get(RoomEvent.Timeline)?.(new MatrixEvent(redaction), { roomId: pinRoom })
    );
    mocks.load.mockResolvedValue(
      new MatrixEvent({
        ...pinnedEvent(sender).event,
        content: {},
        unsigned: { redacted_because: redaction },
      })
    );

    mocks.pins = pins;
    await act(async () => root!.render(<Canvases />));
    await act(async () => setKnownMindroomAgents(VIEWER, new Set([sender])));
    expect(mocks.load).toHaveBeenCalledTimes(2);
    expect(await listCanvases(SESSION)).toEqual([]);
    expect(titles()).toEqual([]);
  });

  it('still lists the detached pin after an unauthorized redaction names it', async () => {
    const sender = '@planner:example.org';
    mocks.load.mockResolvedValue(pinnedEvent(sender));
    mocks.pins = { canvases: [{ room_id: pinRoom, event_id: '$elsewhere' }] };
    await render();
    expect(await listCanvases(SESSION)).toEqual([]);

    const redaction = new MatrixEvent({
      type: 'm.room.redaction',
      room_id: pinRoom,
      sender: '@visitor:other.example.org',
      content: { redacts: '$elsewhere' },
    });
    // The server still serves the unredacted target.
    mocks.load.mockResolvedValueOnce(pinnedEvent(sender));
    await act(async () => {
      mocks.listeners.get(RoomEvent.Timeline)?.(redaction, { roomId: pinRoom });
      setKnownMindroomAgents(VIEWER, new Set([sender]));
    });
    await waitFor(() => expect(titles()).toEqual(['Shared plan']));
    expect(mocks.load).toHaveBeenCalledTimes(2);
  });

  it.each(['unredacted', 'redacted', 'missing'] as const)(
    'rechecks an indexed detached pin after a redaction when the server target is %s',
    async (target) => {
      await recordCanvas(
        SESSION,
        entry({ canvasId: '$elsewhere', revisionId: '$elsewhere', roomId: pinRoom })
      );
      mocks.pins = { canvases: [{ room_id: pinRoom, event_id: '$elsewhere' }] };
      await render();
      expect(titles()).toEqual(['Plans']);
      expect(mocks.load).not.toHaveBeenCalled();

      const redaction = {
        type: 'm.room.redaction',
        event_id: '$redaction',
        room_id: pinRoom,
        sender: target === 'unredacted' ? '@visitor:other.example.org' : AGENT,
        origin_server_ts: 2,
        content: { redacts: '$elsewhere' },
        unsigned: {},
      };
      const serverEvent =
        target === 'redacted'
          ? new MatrixEvent({
              ...pinnedEvent().event,
              content: {},
              unsigned: { redacted_because: redaction },
            })
          : pinnedEvent();
      mocks.load.mockResolvedValue(target === 'missing' ? undefined : serverEvent);

      // The index recorder has only the target ID, not the detached event.
      const client = {
        getHomeserverUrl: () => HOMESERVER,
        getSafeUserId: () => VIEWER,
        getRoom: () => ({ findEventById: () => undefined }),
      } as unknown as MatrixClient;
      await act(async () => {
        const event = new MatrixEvent(redaction);
        const deletion = recordCanvasEvent(client, event);
        mocks.listeners.get(RoomEvent.Timeline)?.(event, { roomId: pinRoom });
        await deletion;
      });
      await waitFor(() => expect(mocks.load).toHaveBeenCalledTimes(1));
      const expected = target === 'unredacted' ? ['Shared plan'] : [];
      await waitFor(() => expect(titles()).toEqual(expected));
      // Another index read must not fetch the already rechecked pin again.
      await act(async () => recordCanvas(SESSION, entry({ title: 'Another canvas' })));
      await waitFor(() => expect(titles()).toEqual([...expected, 'Another canvas']));
      expect(mocks.load).toHaveBeenCalledTimes(1);
    }
  );

  it('says so when there are no canvases yet', async () => {
    await render();
    expect(container.textContent).toContain('No canvases yet.');
    expect(container.querySelector('table')).toBeNull();
  });
});
