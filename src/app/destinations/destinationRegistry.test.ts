import { describe, expect, it } from 'vitest';
import { SETTINGS, SETTINGS_PAGES } from '../preferences/settingsRegistry';
import { ROOM_SETTING_SECTIONS } from '../preferences/roomSettingDefinitions';
import { CONNECTIONS_VIEWS, isConnectionsHandoff } from '../routes/pathUtils';
import { stepsOf } from '../tour/tourSteps';
import { resolveDestination } from './destinationRegistry';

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

  it('every Connections view stays in the app, and origin syntax cannot smuggle a handoff', () => {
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
    [
      'https://example.test/api',
      'https://a@example.test',
      'https://example.test?',
      'https://example.test#',
      'https://999.999.999.999',
      'https://server.123',
      'https://xn--a.test',
      'https://a\\b',
    ].forEach((server) => {
      expect(resolveDestination('connections/agents', { server })).toMatchObject({
        ok: false,
        code: 'invalid',
      });
    });
    expect(resolveDestination('connections/models', { agent: 'researcher' })).toMatchObject({
      ok: false,
    });
    expect(resolveDestination('connections/keys', { agent: 'researcher' })).toMatchObject({
      ok: true,
    });
  });
});
