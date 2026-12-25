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
vi.mock('./StorageStatusCard', () => ({ StorageStatusCard: () => null }));

afterEach(cleanup);

const renderStorage = () => {
  const client = createClient({ baseUrl: 'https://example.test', userId: '@reader:example.test' });
  render(
    <MatrixClientProvider value={client}>
      <StorageOffline requestClose={vi.fn()} />
    </MatrixClientProvider>
  );
  return client;
};

it('places one prefetch picker below its description, next to the history guidance', () => {
  renderStorage();
  const pickers = screen
    .getAllByRole('button')
    .filter((button) => button.getAttribute('aria-description') === 'Prefetch scope');
  expect(pickers).toHaveLength(1);
  const picker = pickers[0]!;
  const guidance = screen.getByText('Include more history');
  const description = screen.getByText('Which rooms are kept ready in the background');

  const tile = picker.closest('[data-setting-id]');
  expect(tile?.getAttribute('data-setting-id')).toBe('prefetchScope');
  const historyCard = guidance.closest('[data-sequence-card]');
  const prefetchCard = picker.closest('[data-sequence-card]');
  expect(historyCard?.parentElement?.nextElementSibling).toBe(prefetchCard?.parentElement);
  expect(historyCard?.parentElement?.children).toHaveLength(1);
  expect(prefetchCard?.parentElement?.children).toHaveLength(1);
  expect(description.parentElement?.nextElementSibling).toBe(picker.parentElement);
});

it('shows the existing notice when cache clear refuses pending meeting capture', async () => {
  const client = renderStorage();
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
