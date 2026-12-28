import { MatrixEvent } from 'matrix-js-sdk';
import { describe, expect, it } from 'vitest';
import { chatUiActionToDestination } from '../matrix/protocol/chatUiProtocol';
import { SETTINGS, SETTINGS_PAGES, type SettingsContext } from '../preferences/settingsRegistry';
import { ROOM_SETTING_SECTIONS, RoomSettingsPage } from '../preferences/roomSettingDefinitions';
import { CONNECTIONS_VIEWS, isConnectionsHandoff } from '../routes/pathUtils';
import { stepsOf } from '../tour/tourSteps';
import {
  evaluateDestinationAvailability,
  resolveDestination,
  type DestinationRequest,
} from './destinationRegistry';
import { parseDestinationHref } from './destinationUrl';

const settings: SettingsContext = {
  native: false,
  capacitor: false,
  nativeIOS: false,
  nativeAndroid: false,
  diagnostics: false,
  localMindroom: false,
  serverAdmin: false,
  useSystemTheme: false,
  developerTools: false,
  errorReporting: false,
  railButtons: {},
  nativeUpdate: false,
  macApp: false,
  hasPlugins: false,
  desktopAccess: false,
  meetingCapture: false,
};

describe('shared UI destinations', () => {
  it('resolves every app page and setting from the Settings registry, including Advanced', () => {
    SETTINGS_PAGES.forEach((page) => {
      expect(resolveDestination(`settings/${page.id}`)).toMatchObject({ ok: true });
      if ('aliases' in page) {
        page.aliases.forEach((alias) => {
          expect(resolveDestination(`settings/${alias}`)).toMatchObject({
            ok: true,
            id: `settings/${page.id}`,
          });
        });
      }
    });
    SETTINGS.forEach((setting) => {
      expect(resolveDestination('settings', { setting: setting.id })).toMatchObject({
        ok: true,
        id: `settings/${setting.page}`,
      });
    });
    expect(
      resolveDestination('settings/notifications', { setting: 'messageSpacing' })
    ).toMatchObject({ ok: false, code: 'invalid' });
  });

  it('resolves each room setting without losing its room or thread identity', () => {
    ROOM_SETTING_SECTIONS.flatMap((section) => section.settings).forEach(({ key }) => {
      const params = { setting: key, room: '#room:example.test', thread: '$root' };
      expect(resolveDestination('room/settings/mindroom', params)).toMatchObject({
        ok: true,
        params,
      });
    });
  });

  it('registers every room settings page', () => {
    for (const page of Object.values(RoomSettingsPage)) {
      const id = `room/settings/${page}`;
      expect(resolveDestination(id)).toMatchObject({ ok: true, id });
    }
  });

  it('accepts exactly the live steps for the requested tour length', () => {
    for (const { id: step } of stepsOf('full')) {
      expect(resolveDestination('dialog/tour', { step }).ok).toBe(true);
      expect(resolveDestination('dialog/tour', { level: 'full', step }).ok).toBe(true);
      expect(resolveDestination('dialog/tour', { level: 'quick', step }).ok).toBe(
        stepsOf('quick').some(({ id }) => id === step)
      );
    }
    expect(resolveDestination('dialog/tour', { level: 'quick' }).ok).toBe(true);
  });

  it('keeps every Connections view in the app', () => {
    CONNECTIONS_VIEWS.forEach((view) => {
      const result = resolveDestination(`connections/${view}`, {
        server: 'https://example.test:8443',
      });
      expect(result.ok).toBe(true);
      if (!result.ok || !result.path) throw new Error('Expected an app path');
      const url = new URL(result.path, 'https://example.test');
      expect(url.searchParams.get('view')).toBe(view);
      expect(isConnectionsHandoff(url.pathname, url.search, false)).toBe(false);
    });
  });

  it.each([
    ['https://example.test/', 'https://example.test'],
    ['https://EXAMPLE.test:443/', 'https://example.test'],
    ['https://example.test:8443', 'https://example.test:8443'],
    ['http://localhost:8400/', 'http://localhost:8400'],
    ['http://LOCALHOST:80/', 'http://localhost'],
    ['http://127.0.0.1:9000', 'http://127.0.0.1:9000'],
    ['http://[::1]:9000', 'http://[::1]:9000'],
    ['https://bücher.test', 'https://xn--bcher-kva.test'],
    ['https://xn--bcher-kva.test', 'https://xn--bcher-kva.test'],
  ])('routes Connections hint %s as the canonical origin', (server, origin) => {
    const result = resolveDestination('connections/agents', { server });
    if (!result.ok || !result.path) throw new Error('Expected a Connections path');
    const url = new URL(result.path, 'https://example.test');
    expect(url.searchParams.get('server')).toBe(origin);
    expect(isConnectionsHandoff(url.pathname, url.search, false)).toBe(false);
  });

  // Malformed IDNA labels are handled differently by URL implementations.
  it.each([
    'https://example.test/api',
    'https://a@example.test',
    'https://example.test?',
    'https://example.test#',
    'https://999.999.999.999',
    'https://server.123',
    'https://[2001::db8::1]',
    'https://example.test:65536',
    'https://a\\b',
  ])('rejects invalid Connections origin %s', (server) => {
    expect(resolveDestination('connections/agents', { server })).toMatchObject({
      ok: false,
      code: 'invalid',
    });
  });

  it('accepts an agent only in the relevant Connections views', () => {
    expect(resolveDestination('connections/models', { agent: 'researcher' })).toMatchObject({
      ok: false,
    });
    expect(resolveDestination('connections/keys', { agent: 'researcher' })).toMatchObject({
      ok: true,
    });
  });

  it('allows the Canvas link and dedicated show_canvas, but not generic agent opens', () => {
    const destination = 'room/panel/canvas';
    const roomId = '!room:example.test';
    const sender = { eventId: '$notice', agentUserId: '@mindroom_dev:example.test' };
    const availability = (request: DestinationRequest) => {
      const target = resolveDestination(request.destination, request.params);
      if (!target.ok) throw new Error('Expected a Canvas destination');
      return evaluateDestinationAvailability(target, { platform: 'web', settings, request });
    };
    const link = parseDestinationHref('mindroom://ui/room/panel/canvas?eventId=%24canvas');
    if (!link) throw new Error('Expected a Canvas link');
    expect(availability(link)).toBeUndefined();
    expect(availability({ destination })).toBeUndefined();
    for (const params of [undefined, link.params]) {
      const generic = chatUiActionToDestination(
        { ...sender, action: 'open_destination', destination, params },
        roomId
      );
      expect(availability(generic)).toBe('unavailable');
    }
    const dedicated = chatUiActionToDestination(
      {
        ...sender,
        action: 'show_canvas',
        canvas: { title: 'Example', html: '<p>Example</p>' },
        event: new MatrixEvent({ event_id: sender.eventId, room_id: roomId }),
        requesterId: '@alice:example.test',
        revisionEventId: sender.eventId,
      },
      roomId
    );
    expect(availability(dedicated)).toBeUndefined();
  });

  it.each([
    [undefined, undefined],
    ['dev', undefined],
    ['@mindroom_dev:example.test', undefined],
    ['other', 'agentScope'],
    ['mindroom_dev', 'agentScope'],
    ['@mindroom_other:example.test', 'agentScope'],
    ['@mindroom_dev:other.test', 'agentScope'],
  ] as const)('checks Computer agent scope against the trusted sender for %s', (agent, error) => {
    const target = resolveDestination('room/panel/computer', agent ? { agent } : {});
    if (!target.ok) throw new Error('Expected a Computer destination');
    expect(
      evaluateDestinationAvailability(target, {
        platform: 'web',
        settings,
        request: {
          destination: target.id,
          params: target.params,
          initiator: 'agent',
          senderAgentUserId: '@mindroom_dev:example.test',
          source: { roomId: '!room:example.test' },
        },
      })
    ).toBe(error);
  });
});
