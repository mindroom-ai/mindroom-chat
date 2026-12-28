import { act, create } from 'react-test-renderer';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NavToActivePathProvider } from './useNavToActivePath';
import { getStoredNavToActivePath, makeNavToActivePathAtom } from './navToActivePath';
import { getOutsideNeedsYouPath } from './pathSearchParam';
import { getSpaceRoomPath, getSpaceThreadsPath } from './pathUtils';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { useNavToActivePathMapper } from './useNavToActivePathMapper';
import { destinationVisitState } from './historyStack';

let navigate: ReturnType<typeof useNavigate>;
const saved = new Map<string, string>();

function Mapper({
  navId,
  preserveMobileContent,
}: {
  navId: string;
  preserveMobileContent?: boolean;
}) {
  navigate = useNavigate();
  useNavToActivePathMapper(navId, preserveMobileContent);
  return null;
}

beforeEach(() => {
  saved.clear();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
  });
  vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
});
afterEach(() => vi.unstubAllGlobals());

describe('remembered navigation content', () => {
  it('keeps the ordinary Home path when presenting a thread', () => {
    const userId = '@alice:example.org';
    const room = '/home/!room%3Aexample.org';
    const search = '?threadId=%24thread';
    const savedPath = () => getStoredNavToActivePath(userId).get('home');
    const atom = makeNavToActivePathAtom(userId);
    let renderer: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        <MemoryRouter initialEntries={[room]}>
          <NavToActivePathProvider value={atom}>
            <Mapper navId="home" preserveMobileContent />
          </NavToActivePathProvider>
        </MemoryRouter>
      );
    });
    expect(savedPath()).toEqual({ pathname: room, search: '', hash: '' });
    act(
      () => void navigate(`${room}${search}`, { state: destinationVisitState('room', 'in-place') })
    );
    expect(savedPath()).toEqual({ pathname: room, search: '', hash: '' });
    act(() => void navigate(`${room}${search}`));
    expect(savedPath()).toEqual({ pathname: room, search, hash: '' });
    act(() => renderer.unmount());
  });

  it.each([
    ['home', true],
    ['direct', true],
    ['!space:example.org', true],
    ['inbox', false],
    ['explore', false],
  ] as const)(
    'records the intended path when opening the mobile %s list',
    (navId, preserveMobileContent) => {
      const atom = makeNavToActivePathAtom('@alice:example.org');
      const root = `/${encodeURIComponent(navId)}/`;
      const content = `${root}!room:example.org/?threadId=%24thread`;
      let renderer: ReturnType<typeof create>;
      act(() => {
        renderer = create(
          <MemoryRouter initialEntries={[content]}>
            <ScreenSizeProvider value={ScreenSize.Mobile}>
              <NavToActivePathProvider value={atom}>
                <Mapper navId={navId} preserveMobileContent={preserveMobileContent} />
              </NavToActivePathProvider>
            </ScreenSizeProvider>
          </MemoryRouter>
        );
      });
      act(() => {
        void navigate(root);
      });
      const paths = JSON.parse(saved.get('navToActivePath@alice:example.org') ?? '{}');
      expect(paths[navId]).toEqual(
        preserveMobileContent
          ? { pathname: `${root}!room:example.org/`, search: '?threadId=%24thread', hash: '' }
          : { pathname: root, search: '', hash: '' }
      );
      act(() => renderer.unmount());
    }
  );

  it('keeps the last space destination for the outside-needs-you view but remembers All threads', () => {
    const userId = '@alice:example.org';
    const spaceId = '!space:example.org';
    const room = getSpaceRoomPath(spaceId, '!room:example.org');
    const allThreads = getSpaceThreadsPath(spaceId);
    const atom = makeNavToActivePathAtom(userId);
    const savedPath = () => getStoredNavToActivePath(userId).get(spaceId);
    let renderer: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        <MemoryRouter initialEntries={[room]}>
          <NavToActivePathProvider value={atom}>
            <Mapper navId={spaceId} preserveMobileContent />
          </NavToActivePathProvider>
        </MemoryRouter>
      );
    });
    act(() => void navigate(getOutsideNeedsYouPath(spaceId)));
    expect(savedPath()).toEqual({ pathname: room, search: '', hash: '' });
    act(() => void navigate(allThreads));
    expect(savedPath()).toEqual({ pathname: allThreads, search: '', hash: '' });
    act(() => renderer.unmount());
  });
});
