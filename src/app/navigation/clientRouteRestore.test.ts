import { describe, expect, it } from 'vitest';
import { canonicalizeSessionPathname, routeAliases } from './clientRouteRestore';

const answers = new Map([
  ['#s:x', '!space%2F:x'],
  ['#r:x', '!room/east:x'],
]);
const canonical = (path: string) =>
  canonicalizeSessionPathname(path, (alias) => answers.get(alias));

describe('client route addresses', () => {
  it.each(['home', 'direct', 'room', 'threads', 'activity'])(
    'preserves the event in /%s links',
    (section) => {
      const path = `/${section}/%23r%3Ax/%24reply%252F/`;
      expect(routeAliases(path)).toEqual(['#r:x']);
      expect(canonical(path)).toBe(`/${section}/!room%2Feast%3Ax/%24reply%252F`);
    }
  );

  it('resolves the Space and room independently without interpreting the event as an alias', () => {
    const path = '/%23s%3Ax/%23r%3Ax/%23event%3Ax/';
    expect(routeAliases(path)).toEqual(['#s:x', '#r:x']);
    expect(canonical(path)).toBe('/!space%252F%3Ax/!room%2Feast%3Ax/%23event%3Ax');
    expect(routeAliases('/%23s%3Ax/%23s%3Ax/')).toEqual(['#s:x']);
    expect(canonical('/%23s%3Ax/%23unknown%3Ax/')).toBe('/!space%252F%3Ax/%23unknown%3Ax');
  });

  it.each([
    ['/home/', '/home'],
    ['/activity/invites/', '/activity/invites'],
    ['/HOME/%23r%3Ax/', '/HOME/!room%2Feast%3Ax'],
    ['/%23s%3Ax/', '/!space%252F%3Ax'],
    ['/%23s%3Ax/lobby/', '/!space%252F%3Ax/lobby'],
    ['/%23s%3Ax/search/', '/!space%252F%3Ax/search'],
    ['/home/%E0%A4%A/', '/home/%25E0%25A4%25A'],
    ['/a/b/c/d/', '/a/b/c/d/'],
    ['/', '/'],
  ])('keeps the route shape of %s', (path, saved) => {
    expect(canonical(path)).toBe(saved);
  });
});
