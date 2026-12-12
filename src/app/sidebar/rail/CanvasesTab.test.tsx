// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { waitFor } from '@testing-library/react';
import { IDBFactory } from 'fake-indexeddb';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import type { MatrixEvent } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSessionId } from '../../matrix/session/sessions';
import { listCanvases, recordCanvas } from '../../canvas/canvasIndexStore';
import { setKnownMindroomAgents } from '../../matrix/protocol/agentTrustStore';
import { CanvasesTab } from './CanvasesTab';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const VIEWER = '@alice:example.org';
const HOMESERVER = 'https://example.org';

const state = vi.hoisted(() => ({
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the types do not check without it
  pins: undefined as unknown,
  mx: {
    getSafeUserId: () => '@alice:example.org',
    getHomeserverUrl: () => 'https://example.org',
  },
}));

vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => state.mx }));
vi.mock('../../matrix/hooks/useAccountData', () => ({
  useAccountData: () =>
    state.pins ? ({ getContent: () => state.pins } as unknown as MatrixEvent) : undefined,
}));
vi.mock('../../ui/sidebar/SidebarItem', () => ({
  SidebarItem: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SidebarItemTooltip: ({ children }: { children: (ref: () => void) => React.ReactNode }) => (
    <>{children(() => undefined)}</>
  ),
  SidebarAvatar: ({ as, ...props }: { as?: string } & Record<string, unknown>) =>
    React.createElement(as ?? 'div', props),
}));
vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn }) };
});

let root: Root | undefined;
let container: HTMLDivElement;

const render = async (path = '/home/') => {
  container = document.createElement('div');
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <MemoryRouter initialEntries={[path]}>
        <CanvasesTab />
      </MemoryRouter>
    )
  );
  await settle();
};

// Longer than the 100 ms the tab waits after list changes.
const settle = () =>
  act(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 150);
    });
  });

const tab = () => container.querySelector('button[aria-label="Canvases"]');

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  state.pins = undefined;
});

afterEach(() => {
  act(() => root?.unmount());
  setKnownMindroomAgents(VIEWER, new Set());
});

describe('CanvasesTab', () => {
  it('stays hidden until a canvas is listed, then shows', async () => {
    await render();
    expect(tab()).toBeNull();
    await act(async () =>
      recordCanvas(createSessionId(HOMESERVER, VIEWER), {
        canvasId: '$canvas',
        roomId: '!room:example.org',
        agentUserId: '@mindroom_planner:example.org',
        title: 'Plans',
        revisionId: '$canvas',
        createdTs: 1,
        updatedTs: 1,
        shared: false,
      })
    );
    await settle();
    expect(tab()).not.toBeNull();
  });

  it('starts from the last answer when the sidebar mounts again', async () => {
    await act(async () =>
      recordCanvas(createSessionId(HOMESERVER, VIEWER), {
        canvasId: '$canvas',
        roomId: '!room:example.org',
        agentUserId: '@mindroom_planner:example.org',
        title: 'Plans',
        revisionId: '$canvas',
        createdTs: 1,
        updatedTs: 1,
        shared: false,
      })
    );
    await render();
    expect(tab()).not.toBeNull();
    act(() => root?.unmount());
    // No wait for IndexedDB: phones rebuild the sidebar on every navigation screen.
    container = document.createElement('div');
    root = createRoot(container);
    act(() =>
      root!.render(
        <MemoryRouter initialEntries={['/home/']}>
          <CanvasesTab />
        </MemoryRouter>
      )
    );
    expect(tab()).not.toBeNull();
  });

  it('hides when the only unpinned canvas loses custom-agent trust', async () => {
    const sender = '@planner:example.org';
    const session = createSessionId(HOMESERVER, VIEWER);
    setKnownMindroomAgents(VIEWER, new Set([sender]));
    await recordCanvas(session, {
      canvasId: '$canvas',
      roomId: '!room:example.org',
      agentUserId: sender,
      title: 'Plans',
      revisionId: '$canvas',
      createdTs: 1,
      updatedTs: 1,
      shared: false,
    });
    await render();
    expect(tab()).not.toBeNull();

    act(() => setKnownMindroomAgents(VIEWER, new Set()));
    await waitFor(() => expect(tab()).toBeNull());
    expect(await listCanvases(session)).toHaveLength(1);
  });

  it('shows for a pinned canvas this browser has not listed', async () => {
    state.pins = { canvases: [{ room_id: '!room:example.org', event_id: '$elsewhere' }] };
    await render();
    expect(tab()).not.toBeNull();
  });

  it('stays while its page is open', async () => {
    await render('/canvases/');
    expect(tab()).not.toBeNull();
  });
});
