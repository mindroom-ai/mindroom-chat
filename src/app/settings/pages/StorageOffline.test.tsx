// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createClient } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import {
  clearAllCacheAndReload,
  MeetingCaptureInProgress,
} from '../../account/lifecycle/sessionLifecycle';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { StorageOffline } from './StorageOffline';

vi.mock('../../account/lifecycle/sessionLifecycle', async (original) => ({
  ...(await original<typeof import('../../account/lifecycle/sessionLifecycle')>()),
  clearAllCacheAndReload: vi.fn(),
}));
vi.mock('./PrefetchSettings', () => ({
  PrefetchSettings: () => null,
  SelectPrefetchScope: () => null,
}));
vi.mock('./StorageStatusCard', () => ({ StorageStatusCard: () => null }));

afterEach(cleanup);

it('shows the existing notice when cache clear refuses pending meeting capture', async () => {
  const client = createClient({ baseUrl: 'https://example.test', userId: '@reader:example.test' });
  render(
    <MatrixClientProvider value={client}>
      <StorageOffline requestClose={vi.fn()} />
    </MatrixClientProvider>
  );
  const clear = screen.getByRole('button', { name: 'Clear Cache' });
  vi.mocked(clearAllCacheAndReload)
    .mockRejectedValueOnce(new MeetingCaptureInProgress())
    .mockResolvedValueOnce(undefined);
  fireEvent.click(clear);
  await screen.findByText('Finish meeting transcription before continuing.');
  fireEvent.click(clear);
  expect(clearAllCacheAndReload).toHaveBeenNthCalledWith(2, client);
  expect(screen.queryByText('Finish meeting transcription before continuing.')).toBeNull();
});
