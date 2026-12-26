// @vitest-environment jsdom
import { DestinationTestProvider } from '../navigation/test-utils/DestinationTestProvider';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentConnectLinkFeature, personalOAuthPath } from './AgentConnectLinks';

const mocks = vi.hoisted(() => ({
  isNativePlatform: vi.fn(() => false),
  openPortal: vi.fn(() => 'opened'),
  urls: ['https://app.example.org'],
  trusted: ['https://app.example.org'],
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: mocks.isNativePlatform },
}));
vi.mock('./useConnectionsHandoffServers', () => ({
  useConnectionsHandoffServers: () => ({ urls: mocks.urls }),
}));
vi.mock('./useOpenConnectionsPortal', () => ({
  useOpenConnectionsPortal: () => mocks.openPortal,
}));

vi.mock('./useConnectionsTransport', () => ({
  useConnectionsServerOrigins: () => mocks.trusted,
}));

const CONNECT_PATH =
  '/api/oauth/slack/authorize?connect_token=t&agent_name=mind_alice&execution_scope=user';

describe('personalOAuthPath', () => {
  const app = (path: string) => `https://app.example.org${path}`;
  const agentPath = '/api/oauth/slack/authorize?connect_token=t&execution_scope=user_agent';
  const resetPath =
    '/api/oauth/google_gmail/reset?agent_name=mind&execution_scope=user&reset_token=t';
  it.each([
    [app(CONNECT_PATH), CONNECT_PATH],
    [app(agentPath), agentPath],
    [app(resetPath), resetPath],
    [app('/api/oauth/slack/authorize?connect_token=t&execution_scope=shared'), undefined],
    [app('/api/oauth/google_gmail/reset?reset_token=t&execution_scope=shared'), undefined],
    [app('/api/oauth/slack/authorize?agent_name=mind'), undefined],
    [app('/api/oauth/slack/authorize?execution_scope=user'), undefined],
    [app('/api/oauth/slack/reset?connect_token=t&execution_scope=user'), undefined],
    [app('/api/oauth/slack/callback?code=c&execution_scope=user'), undefined],
  ])('maps %s to OAuth next=%s', (href, next) => {
    expect(personalOAuthPath(new URL(href))).toBe(next);
  });
});

describe('AgentConnectLinkFeature', () => {
  let renderer: ReactTestRenderer | undefined;
  let anchor: HTMLAnchorElement;

  let location: ReturnType<typeof useLocation>;
  function Subject() {
    location = useLocation();
    const navigate = useNavigate();
    return (
      <DestinationTestProvider navigate={(path) => void navigate(path)}>
        <AgentConnectLinkFeature />
      </DestinationTestProvider>
    );
  }
  const tree = () => (
    <MemoryRouter initialEntries={['/home/room/%21test%3Aexample.org/?tab=thread#focused']}>
      <Subject />
    </MemoryRouter>
  );
  const render = () =>
    act(() => {
      renderer = create(tree());
    });
  const click = (init: MouseEventInit = {}, target: Element = anchor) => {
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init });
    target.dispatchEvent(event);
    return event;
  };

  beforeEach(() => {
    mocks.isNativePlatform.mockReset().mockReturnValue(false);
    mocks.openPortal.mockReset().mockReturnValue('opened');
    mocks.urls = ['https://app.example.org'];
    mocks.trusted = ['https://app.example.org'];
    anchor = document.createElement('a');
    anchor.href = `https://app.example.org${CONNECT_PATH}`;
    anchor.target = '_blank';
    anchor.innerHTML = '<span>link</span>';
    document.body.append(anchor);
  });
  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    anchor.remove();
  });

  it('opens a clicked connect link through the signed-in portal instead of the browser', () => {
    render();
    const event = click({}, anchor.querySelector('span')!);
    expect(mocks.openPortal).toHaveBeenCalledWith('https://app.example.org', {
      next: CONNECT_PATH,
    });
    expect(event.defaultPrevented).toBe(true);
  });

  it.each([
    ['/connections/', '?view=agents'],
    ['/connections/#model-accounts', '?view=models'],
    ['/connections/models', '?view=models'],
    ['/connections/apps', '?view=apps'],
    ['/connections/#agent-%6Dind_bob', '?view=agents&agent=mind_bob'],
    ['/connections', '?view=agents'],
    ['/connections/egress', '?view=keys'],
    ['/connections/egress/#egress-agent-%73hared_dev', '?view=keys&agent=shared_dev'],
    ['/connections/contacts', '?view=contacts'],
  ])('opens %s in Chat at %s on bundled and web platforms', (path, search) => {
    mocks.isNativePlatform.mockReturnValue(path.endsWith('contacts'));
    render();
    anchor.href = `https://app.example.org${path}`;
    act(() => expect(click().defaultPrevented).toBe(true));
    expect(mocks.openPortal).not.toHaveBeenCalled();
    expect(location.pathname).toBe('/manage-connections/');
    expect(Object.fromEntries(new URLSearchParams(location.search))).toEqual({
      ...Object.fromEntries(new URLSearchParams(search)),
      server: 'https://app.example.org',
    });
    expect(location.state).toBeNull();
  });

  it.each([CONNECT_PATH, '/connections/#model-accounts'])(
    'leaves misleading links to %s for message confirmation',
    (path) => {
      render();
      anchor.href = `https://app.example.org${path}`;
      anchor.textContent = 'https://trusted.example';
      expect(click().defaultPrevented).toBe(false);
      expect(mocks.openPortal).not.toHaveBeenCalled();
    }
  );

  it.each([CONNECT_PATH, '/connections/#model-accounts'])(
    'leaves %s to the browser when the signed-in popup is blocked',
    (path) => {
      mocks.trusted = [];
      mocks.openPortal.mockReturnValue('blocked');
      render();
      anchor.href = `https://app.example.org${path}`;
      expect(click().defaultPrevented).toBe(false);
      expect(mocks.openPortal).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    { button: 1 },
    { ctrlKey: true },
    { metaKey: true },
    { shiftKey: true },
    { altKey: true },
  ])('leaves %o clicks to the browser', (init) => {
    render();
    for (const path of [CONNECT_PATH, '/connections/']) {
      anchor.href = `https://app.example.org${path}`;
      expect(click(init).defaultPrevented).toBe(false);
    }
    expect(mocks.openPortal).not.toHaveBeenCalled();
  });

  it.each([
    `https://other.example.org${CONNECT_PATH}`,
    'https://other.example.org/connections/',
    'https://app.example.org/connections/?next=/api/oauth/slack/authorize',
    'https://app.example.org/connections/?intent=signin',
    'https://app.example.org/connections/mcp/authorize',
    'https://app.example.org/connections/unknown',
    'https://app.example.org/connections/#unknown',
    'https://app.example.org/connections/apps?next=/connections/models',
    'https://app.example.org/connections/models#unknown',
    'https://app.example.org/connections/#agent-some%2Fone',
    'https://app.example.org/connections/#agent-%E0%A4%A',
    'https://app.example.org/connections/egress#egress-agent-some%2Fone',
    'https://app.example.org/connections/egress#egress-agent-%E0%A4%A',
    'https://name:pass@app.example.org/connections/',
    '/connections',
    'https://app.example.org/api/oauth/slack/authorize?connect_token=t&execution_scope=shared',
    'https://app.example.org/api/oauth/slack/reset?reset_token=t&execution_scope=shared',
    'https://app.example.org/api/oauth/slack/authorize?agent_name=mind',
  ])('leaves %s to the browser', (href) => {
    render();
    anchor.href = href;
    expect(click().defaultPrevented).toBe(false);
    expect(mocks.openPortal).not.toHaveBeenCalled();
  });

  it('follows the current backend list', () => {
    mocks.urls = [];
    render();
    expect(click().defaultPrevented).toBe(false);
    mocks.urls = ['https://app.example.org'];
    act(() => renderer!.update(tree()));
    expect(click().defaultPrevented).toBe(true);
  });

  it.each([
    ['/connections', '/connections/'],
    ['/connections/#model-accounts', '/connections/#model-accounts'],
    ['/connections/models', '/connections/models'],
    ['/connections/apps', '/connections/apps'],
    ['/connections/#agent-%6Dind_bob', '/connections/#agent-mind_bob'],
    ['/connections/contacts/', '/connections/contacts/'],
    [
      '/connections/egress#egress-agent-%73hared_dev',
      '/connections/egress#egress-agent-%73hared_dev',
    ],
  ])('opens a signed-in web popup for the discovered %s link', (path, portalPath) => {
    mocks.trusted = [];
    render();
    anchor.href = `https://app.example.org${path}`;
    expect(click().defaultPrevented).toBe(true);
    expect(mocks.openPortal).toHaveBeenCalledExactlyOnceWith('https://app.example.org', {
      portalPath,
    });
    expect(anchor.href).toBe(`https://app.example.org${path}`);
  });

  it('leaves discovered portal links to the browser in bundled apps', () => {
    mocks.trusted = [];
    mocks.isNativePlatform.mockReturnValue(true);
    render();
    anchor.href = 'https://app.example.org/connections/#model-accounts';
    expect(click().defaultPrevented).toBe(false);
    expect(mocks.openPortal).not.toHaveBeenCalled();
  });

  it('leaves personal OAuth links to the native shell and stops listening when unmounted', () => {
    mocks.isNativePlatform.mockReturnValue(true);
    render();
    expect(click().defaultPrevented).toBe(false);
    act(() => renderer!.unmount());
    mocks.isNativePlatform.mockReturnValue(false);
    renderer = undefined;
    render();
    act(() => renderer!.unmount());
    renderer = undefined;
    expect(click().defaultPrevented).toBe(false);
    expect(mocks.openPortal).not.toHaveBeenCalled();
  });
});
