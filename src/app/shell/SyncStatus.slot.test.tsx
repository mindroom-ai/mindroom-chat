// @vitest-environment jsdom
import { EventEmitter } from 'events';
import { act, cleanup, render } from '@testing-library/react';
import { getDefaultStore } from 'jotai';
import { ClientEvent, SyncState, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pageNoticeSlotAtom } from '../ui/noticeSlots';
import { SyncStatus } from './SyncStatus';
import { Progress } from './SyncStatus.css';

const media = vi.hoisted(() => ({ unavailable: false }));
vi.mock('../matrix/hooks/useMediaAuthentication', () => ({
  useMediaAuthenticationUnavailable: () => media.unavailable,
}));
vi.mock('../native/cloudflareAccess', () => ({ useCloudflareAccessSignInRequired: () => false }));

const client = () =>
  Object.assign(new EventEmitter(), {
    getHomeserverUrl: () => 'https://matrix.example',
  }) as unknown as MatrixClient;

describe('SyncStatus with the page notice place', () => {
  afterEach(() => {
    cleanup();
    getDefaultStore().set(pageNoticeSlotAtom, null);
    document.body.innerHTML = '';
    media.unavailable = false;
  });

  it('shows its pill in the page notice place and reads it out where it is mounted', () => {
    const place = document.body.appendChild(document.createElement('div'));
    act(() => getDefaultStore().set(pageNoticeSlotAtom, place));
    const { container } = render(<SyncStatus mx={client()} reported={false} />);

    expect(place.querySelector('[data-testid="client-sync-status"]')?.textContent).toBe(
      'Catching up...'
    );
    expect(container.querySelector('[data-testid="client-sync-status"]')).toBeNull();
    expect(container.querySelector('[data-sync-status-announcement]')?.textContent).toBe(
      'Catching up...'
    );
  });

  it('shows a progress line on phones only while catching up, without losing the readout', () => {
    const place = document.body.appendChild(document.createElement('div'));
    place.setAttribute('data-phone', '');
    act(() => getDefaultStore().set(pageNoticeSlotAtom, place));
    const mx = client();
    const { container, rerender } = render(<SyncStatus mx={mx} reported={false} />);
    const status = () => place.querySelector('[data-testid="client-sync-status"]');
    const sync = (state: SyncState) =>
      act(() => {
        mx.emit(ClientEvent.Sync, state, null);
      });

    expect(status()?.matches(`.${Progress}[aria-hidden="true"]`)).toBe(true);
    expect(container.querySelector('[data-sync-status-announcement]')?.textContent).toBe(
      'Catching up...'
    );
    sync(SyncState.Prepared);
    rerender(<SyncStatus mx={mx} />);
    expect(status()?.classList.contains(Progress)).toBe(true);
    sync(SyncState.Error);
    expect(status()?.textContent).toBe('Connection Lost!');
    sync(SyncState.Catchup);
    expect(status()?.classList.contains(Progress)).toBe(true);
    media.unavailable = true;
    sync(SyncState.Syncing);
    expect(status()?.textContent).toContain("Some images can't load in this window");
  });
});
