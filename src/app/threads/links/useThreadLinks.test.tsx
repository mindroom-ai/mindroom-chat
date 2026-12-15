import { createClient, Room } from 'matrix-js-sdk';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import { SyncEngineProvider } from '../../event-store/engine/engineContext';
import { createSyncEngine } from '../../event-store/engine/syncEngine';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { ThreadLinkIndexFeature, useThreadLinks } from './useThreadLinks';

it('restarts the mounted thread visit when its engine changes without changing client or session ID', async () => {
  const userId = '@alice:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  const room = new Room('!links:example.org', mx, userId);
  mx.store.storeRoom(room);
  room.updateMyMembership('join');
  const fetchRelations = vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
  const first = createSyncEngine({ mx });
  const second = createSyncEngine({ mx });
  expect(first.sessionId).toBe(second.sessionId);
  const Visit = () => {
    useThreadLinks(room, '$root', true);
    return null;
  };
  const tree = (engine: typeof first) => (
    <MatrixClientProvider value={mx}>
      <SyncEngineProvider engine={engine}>
        <ThreadLinkIndexFeature />
        <Visit />
      </SyncEngineProvider>
    </MatrixClientProvider>
  );
  let rendered: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      rendered = create(tree(first));
    });
    expect(fetchRelations).toHaveBeenCalledTimes(1);
    const initialSignal = fetchRelations.mock.calls[0]?.[4]?.abortSignal;
    expect(initialSignal?.aborted).toBe(false);
    await act(async () => rendered?.update(tree(second)));
    expect(fetchRelations).toHaveBeenCalledTimes(2);
    expect(initialSignal?.aborted).toBe(true);
    expect(fetchRelations.mock.calls[1]?.[4]?.abortSignal?.aborted).toBe(false);
  } finally {
    await act(async () => rendered?.unmount());
    fetchRelations.mockRestore();
  }
});
