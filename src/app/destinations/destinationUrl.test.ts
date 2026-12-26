import { describe, expect, it } from 'vitest';
import { NATIVE_APP_WEB_ORIGIN } from '../routes/nativeAppOrigin';
import {
  formatDestinationUrl,
  isInAppDestinationHref,
  isMindroomUiHref,
  normalizeDestinationForCompare,
  parseDestinationHref,
} from './destinationUrl';

describe('UI destination link syntax', () => {
  it('roundtrips a room and thread without treating the room alias like a URL fragment', () => {
    const params = { thread: '$root', room: '#lobby:example.test' };
    const href = formatDestinationUrl('room/panel/plugin/example/inspector', params);
    expect(href).toBe(
      'mindroom://ui/room/panel/plugin/example/inspector?room=%23lobby%3Aexample.test&thread=%24root'
    );
    expect(parseDestinationHref(href)).toEqual({
      destination: 'room/panel/plugin/example/inspector',
      params,
    });
  });

  it('understands an app hosted on a subpath or using a hash router', () => {
    const link = '/ui/page/plugin/example/one/two/three';
    const expected = { destination: 'page/plugin/example/one/two/three', params: {} };
    expect(
      parseDestinationHref(`https://example.test/chat${link}`, {
        baseUrl: 'https://example.test/chat',
      })
    ).toEqual(expected);
    expect(
      parseDestinationHref(`https://example.test/chat/#${link}`, {
        baseUrl: 'https://example.test/chat/#',
      })
    ).toEqual(expected);
    expect(
      parseDestinationHref(`https://outside.test${link}`, { baseUrl: 'https://example.test/chat' })
    ).toBeUndefined();
  });

  it('recognizes only portable and trusted absolute message links', () => {
    const baseUrl = 'https://example.test/deploy/#/chat';
    const canonical = 'mindroom://ui/settings/appearance?setting=messageSpacing';
    const path = '/ui/settings/appearance?setting=messageSpacing';
    for (const href of [canonical, `${baseUrl}${path}`, `${NATIVE_APP_WEB_ORIGIN}${path}`]) {
      expect(isInAppDestinationHref(href, { baseUrl })).toBe(true);
      expect(normalizeDestinationForCompare(href, { baseUrl })).toBe(canonical);
    }
    for (const href of [path, `${baseUrl}/settings/appearance`, `https://outside.test${path}`]) {
      expect(isInAppDestinationHref(href, { baseUrl })).toBe(false);
      expect(normalizeDestinationForCompare(href, { baseUrl })).toBeUndefined();
    }
  });

  it.each([
    'mindroom://auth/login?loginToken=example',
    'mindroom://ui@outside.test/settings',
    'mindroom://user@ui/settings',
    'mindroom://ui:80/settings',
    'mindroom://ui/../auth',
    'mindroom://ui/%2e%2e/auth',
    'mindroom://ui/settings\\appearance',
    'mindroom://ui/settings\n',
    'mindroom://ui/a/b/c/d/e/f/g',
    'mindroom://ui/settings?setting=one&%73etting=two',
    'mindroom://ui/settings?setting=%00',
    'mindroom://ui/settings?setting=%ff',
    `mindroom://ui/settings?setting=${'a'.repeat(256)}`,
  ])('never treats %j as an app link', (href) => {
    expect(isMindroomUiHref(href)).toBe(false);
    expect(parseDestinationHref(href)).toBeUndefined();
  });
});
