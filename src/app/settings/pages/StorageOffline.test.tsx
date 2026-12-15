// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { MatrixClient } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { clearAllCacheAndReload } from '../../account/lifecycle/sessionLifecycle';
import { MEETING_CAPTURE_PENDING_EVENT } from '../../lib/meetingCaptureTypes';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { StorageOffline } from './StorageOffline';

vi.mock('../../account/lifecycle/sessionLifecycle', () => ({ clearAllCacheAndReload: vi.fn() }));
vi.mock('./PrefetchSettings', () => ({ PrefetchSettings: () => null }));
vi.mock('./StorageStatusCard', () => ({ StorageStatusCard: () => null }));

afterEach(cleanup);

it('blocks Clear Cache and Reload until meeting capture and its drain finish', () => {
  const client = {} as MatrixClient;
  render(
    <MatrixClientProvider value={client}>
      <StorageOffline requestClose={vi.fn()} />
    </MatrixClientProvider>
  );
  const clear = screen.getByRole('button', { name: 'Clear Cache' });
  const pending = new AbortController();
  window.addEventListener(MEETING_CAPTURE_PENDING_EVENT, (event) => event.preventDefault(), {
    signal: pending.signal,
  });
  try {
    fireEvent.click(clear);
    expect(clearAllCacheAndReload).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toBe(
      'Finish meeting transcription before continuing.'
    );
  } finally {
    pending.abort();
  }
  fireEvent.click(clear);
  expect(clearAllCacheAndReload).toHaveBeenCalledExactlyOnceWith(client);
});
