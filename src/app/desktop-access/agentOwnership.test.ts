// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getClientConfig } from '../config/useClientConfig';
import { notifyLocalMindroomConnectionsChanged } from '../local-mindroom/provisioning';
import { clearAgentOwnershipCache, requireOwnedAgent, useAgentOwnership } from './agentOwnership';

vi.mock('../config/useClientConfig', () => ({ getClientConfig: vi.fn() }));
const client = (server = 'mindroom.chat', user = 'alice', token: string | null = 'matrix-token') =>
  ({
    getUserId: () => `@${user}:${server}`,
    getHomeserverUrl: () => `https://${server}`,
    getAccessToken: () => token,
  }) as MatrixClient;
const hosted = client();
const selfHosted = client('example.org');
const code = '@mindroom_code_ab12cd34:mindroom.chat';
const safe = '@mindroom_code:example.org';
const connections = (...entries: unknown[]) => Response.json({ connections: entries });
const ownInstall = { namespace: ' AB12CD34 ', client_name: ' Studio Mac ' };
const request = vi.fn<typeof fetch>();
let listing: () => Response;
let check: () => Response;
let token: () => Response;
const listingCalls = () =>
  request.mock.calls.filter(([url]) => String(url).endsWith('/connections'));
const checkCalls = () =>
  request.mock.calls.filter(([url]) => String(url).endsWith('/check-agents'));

beforeEach(() => {
  clearAgentOwnershipCache();
  vi.mocked(getClientConfig).mockReset();
  listing = () => connections(ownInstall);
  check = () => Response.json({ owned_usernames: [] });
  token = () => Response.json({ access_token: 'openid' });
  request.mockReset().mockImplementation(async (url) => {
    if (String(url).endsWith('/connections')) return listing();
    if (String(url).endsWith('/check-agents')) return check();
    return token();
  });
  vi.stubGlobal('fetch', request);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const force = { forceRefresh: true };

describe('desktop agent ownership', () => {
  it('matches only the viewer’s active namespaces and rejects non-agents before HTTP', async () => {
    for (const invalid of [
      '@human:mindroom.chat',
      '@mindroom_router:mindroom.chat',
      '@mindroom_code:evil.org',
    ]) {
      await expect(requireOwnedAgent(hosted, invalid, force)).rejects.toThrow(/does not belong/);
    }
    expect(request).not.toHaveBeenCalled();
    listing = () =>
      connections(
        ownInstall,
        { namespace: 'ef12', revoked_at: '' },
        { namespace: '', revokedAt: false },
        { revoked_at: '2026-11-15' }
      );
    await expect(requireOwnedAgent(hosted, code)).resolves.toEqual({
      owned: true,
      source: 'namespace',
      matchedNamespace: 'ab12cd34',
      installName: 'Studio Mac',
    });
    for (const localpart of ['code', 'code_ab12cd35', '_ab12cd34', 'code_ef12']) {
      await expect(
        requireOwnedAgent(hosted, `@mindroom_${localpart}:mindroom.chat`)
      ).rejects.toThrow(/does not belong/);
    }
    expect(listingCalls()).toHaveLength(1);
  });

  it.each([{}, { namespace: '  ' }, { namespace: null }, { namespace: 'ab_12' }, null])(
    'fails closed on an invalid active connection %j',
    async (bad) => {
      listing = () => connections(ownInstall, bad);
      await expect(requireOwnedAgent(hosted, code, force)).rejects.toThrow();
    }
  );

  it('checks ambiguous exempt names with OpenID and never probes simple exempt names', async () => {
    listing = () => connections({ namespace: '' });
    for (const name of ['code', 'code_ui']) {
      await expect(
        requireOwnedAgent(hosted, `@mindroom_${name}:mindroom.chat`, force)
      ).resolves.toMatchObject({ source: 'exempt' });
    }
    expect(checkCalls()).toHaveLength(0);
    check = () => Response.json({ owned_usernames: [3, 'MINDROOM_CODE_AB12CD34'] });
    await expect(requireOwnedAgent(hosted, code, force)).resolves.toMatchObject({
      source: 'exempt',
    });
    expect(request).toHaveBeenLastCalledWith(
      'https://mindroom.chat/v1/local-mindroom/check-agents',
      {
        method: 'POST',
        body: '{"usernames":["mindroom_code_ab12cd34"]}',
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'X-Matrix-OpenID-Token': 'openid',
        },
        signal: expect.any(AbortSignal),
      }
    );
    check = () => Response.json({ owned_usernames: ['mindroom_different_ab12cd34'] });
    await expect(requireOwnedAgent(hosted, code, force)).rejects.toThrow(/does not belong/);
  });

  it('falls back only on 404, excluding both known namespace formats', async () => {
    listing = () => connections({ namespace: '' });
    check = () => new Response(null, { status: 404 });
    for (const user of [code, '@mindroom_code_qrstuvwx:mindroom.chat']) {
      await expect(requireOwnedAgent(hosted, user, force)).rejects.toThrow(/does not belong/);
    }
    await expect(
      requireOwnedAgent(hosted, '@mindroom_code_helper:mindroom.chat', force)
    ).resolves.toMatchObject({ source: 'exempt' });
    for (const response of [
      new Response(null, { status: 500 }),
      Response.json({ owned_usernames: 'mindroom_code_helper' }),
    ]) {
      check = () => response;
      await expect(
        requireOwnedAgent(hosted, '@mindroom_code_helper:mindroom.chat', force)
      ).rejects.toThrow();
    }
  });

  it.each([{ showMindRoom: false }, { mindRoomProvisioningUrl: 'https://mindroom.chat' }])(
    'makes no self-hosted requests for %j, but always verifies hosted ownership',
    async (sidebar) => {
      vi.mocked(getClientConfig).mockReturnValue({ sidebar });
      await expect(requireOwnedAgent(selfHosted, safe, force)).resolves.toMatchObject({
        source: 'unmanaged',
      });
      expect(request).not.toHaveBeenCalled();
      await expect(requireOwnedAgent(hosted, code, force)).resolves.toMatchObject({
        source: 'namespace',
      });
    }
  );

  it('ignores a cross-origin override on hosted accounts even with Local MindRoom disabled', async () => {
    vi.mocked(getClientConfig).mockReturnValue({
      sidebar: { showMindRoom: false, mindRoomProvisioningUrl: 'https://other.org' },
    });
    await expect(requireOwnedAgent(hosted, code, force)).resolves.toMatchObject({ owned: true });
    expect(request.mock.calls.map(([url]) => new URL(String(url)).origin)).toEqual([
      'https://mindroom.chat',
      'https://mindroom.chat',
    ]);
  });

  it('accepts only an implicit self-hosted provisioning 404 and caches it for the session', async () => {
    listing = () => new Response(null, { status: 404 });
    await expect(requireOwnedAgent(selfHosted, safe)).resolves.toMatchObject({
      source: 'unmanaged',
    });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86_400_000);
    await expect(requireOwnedAgent(selfHosted, safe)).resolves.toMatchObject({
      source: 'unmanaged',
    });
    expect(listingCalls()).toHaveLength(1);
    await expect(requireOwnedAgent(hosted, code, force)).rejects.toMatchObject({ status: 404 });
    vi.mocked(getClientConfig).mockReturnValue({
      sidebar: { mindRoomProvisioningUrl: 'https://example.org/path' },
    });
    await expect(requireOwnedAgent(selfHosted, safe)).rejects.toThrow(/could not verify/iu);
    expect(listingCalls()).toHaveLength(3);
  });

  it.each([201, 401, 403, 429, 500])(
    'fails closed on unexpected provisioning HTTP %s',
    async (status) => {
      listing = () => Response.json({ connections: [{ namespace: '' }] }, { status });
      await expect(requireOwnedAgent(selfHosted, safe, force)).rejects.toMatchObject({ status });
    }
  );

  it('fails closed on malformed 200s, network errors, token errors and missing authentication', async () => {
    for (const bad of [
      () => Response.json(null),
      () => Response.json({ connections: {} }),
      () => new Response('<html>'),
      () => {
        throw new TypeError('offline');
      },
    ]) {
      listing = bad;
      await expect(requireOwnedAgent(selfHosted, safe, force)).rejects.toThrow();
    }
    token = () => new Response(null, { status: 404 });
    await expect(requireOwnedAgent(selfHosted, safe, force)).rejects.toMatchObject({ status: 404 });
    request.mockClear();
    await expect(
      requireOwnedAgent(client('example.org', 'alice', null), safe, force)
    ).rejects.toThrow(/signed in/);
    expect(request).not.toHaveBeenCalled();
  });

  it('deduplicates passive checks, expires them after five minutes, invalidates by account, and bypasses on force', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const bob = client('mindroom.chat', 'bob');
    await Promise.all([
      requireOwnedAgent(hosted, code),
      requireOwnedAgent(hosted, code),
      requireOwnedAgent(bob, code),
    ]);
    expect(listingCalls()).toHaveLength(2);
    listing = () => connections({ ...ownInstall, revoked_at: '2026-11-01' });
    await expect(requireOwnedAgent(hosted, code, force)).rejects.toThrow(/does not belong/);
    await expect(requireOwnedAgent(hosted, code)).resolves.toMatchObject({ owned: true });
    notifyLocalMindroomConnectionsChanged('@alice:mindroom.chat');
    await expect(requireOwnedAgent(hosted, code)).rejects.toThrow(/does not belong/);
    await expect(requireOwnedAgent(bob, code)).resolves.toMatchObject({ owned: true });
    now.mockReturnValue(301_001);
    await expect(requireOwnedAgent(bob, code)).rejects.toThrow(/does not belong/);
    expect(listingCalls()).toHaveLength(5);
  });

  it('backs off for passive errors, retries from the modal, and updates mounted readers on invalidation', async () => {
    const candidates = [{ userId: code }];
    listing = () => new Response(null, { status: 500 });
    const passive = renderHook(() => useAgentOwnership(hosted, candidates));
    await waitFor(() => expect(passive.result.current.kind).toBe('error'));
    await expect(requireOwnedAgent(hosted, code)).rejects.toThrow();
    expect(listingCalls()).toHaveLength(1);
    listing = () => connections(ownInstall);
    const modal = renderHook(() =>
      useAgentOwnership(hosted, candidates, { maxAgeMs: 30_000, retryErrors: true })
    );
    await waitFor(() => expect(modal.result.current.owned?.has(code)).toBe(true));
    listing = () => connections();
    act(() => modal.result.current.retry());
    await waitFor(() => expect(passive.result.current.owned?.has(code)).toBe(false));
    expect(listingCalls()).toHaveLength(3);
  });

  it('enforces an eight-second deadline combined with caller cancellation, even for a stalled transport', async () => {
    const timeout = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
    request.mockImplementation(() => new Promise(() => {}));
    const first = requireOwnedAgent(hosted, code, force);
    timeout.abort(new Error('deadline'));
    await expect(first).rejects.toThrow('deadline');
    expect(timeoutSpy).toHaveBeenCalledWith(8_000);
    timeoutSpy.mockRestore();
    const caller = new AbortController();
    const second = requireOwnedAgent(hosted, code, { ...force, signal: caller.signal });
    caller.abort(new Error('closed'));
    await expect(second).rejects.toThrow('closed');
  });
});
