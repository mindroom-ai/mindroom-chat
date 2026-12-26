// @vitest-environment jsdom
import { act, create } from 'react-test-renderer';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PasswordLoginForm } from './PasswordLoginForm';
import { login, resolveMatrixIdHomeserver } from './loginUtil';

vi.mock('./loginUtil', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./loginUtil')>()),
  useLoginComplete: vi.fn(),
  resolveMatrixIdHomeserver: vi.fn(async () => 'https://resolved.example.org'),
  login: vi.fn(async () => {
    const { LoginError, LoginFailure } = await import('./loginUtil');
    throw new LoginFailure(LoginError.Forbidden);
  }),
}));
vi.mock('../../../config/useClientConfig', () => ({ useClientConfig: () => ({}) }));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('PasswordLoginForm', () => {
  it('offers the password reset as "Forgot Password?"', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        <MemoryRouter>
          <PasswordLoginForm baseUrl="https://matrix.example.org" server="example.org" />
        </MemoryRouter>
      );
    });
    const texts = renderer.root
      .findAll((node) => typeof node.type === 'string')
      .flatMap((node) => node.children.filter((child) => typeof child === 'string'));
    expect(texts).toContain('Forgot Password?');
  });

  it('points a rejected password at the single sign-on the page offers', async () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        <MemoryRouter>
          <PasswordLoginForm
            baseUrl="https://matrix.example.org"
            server="example.org"
            ssoProviderNames="Example ID"
          />
        </MemoryRouter>
      );
    });
    const form = renderer.root.find((node) => node.type === 'form');
    await act(async () => {
      form.props.onSubmit({
        preventDefault: () => undefined,
        target: { usernameInput: { value: 'alice' }, passwordInput: { value: 'wrong' } },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const texts = renderer.root
      .findAll((node) => typeof node.type === 'string')
      .flatMap((node) => node.children.filter((child) => typeof child === 'string'));
    expect(texts).toContain(
      'This account may use Example ID sign-in. Use the Example ID button above.'
    );
  });
});

it.each(['unmatched move', 'verified move', 'edited move'])(
  'only an unchanged validated desktop move uses its stored login endpoint: %s',
  async (mode) => {
    vi.stubGlobal('mindroomDesktop', { profiles: {} });
    const userId = '@opal:matrix.example';
    const baseUrl = 'https://delegated.example.org/api';
    const moveUserId = mode === 'unmatched move' ? undefined : userId;
    const submittedUserId = mode === 'edited move' ? '@jade:matrix.example' : userId;
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        <MemoryRouter initialEntries={['/login/?account=%40opal%3Amatrix.example']}>
          <PasswordLoginForm baseUrl={baseUrl} server="matrix.example" moveUserId={moveUserId} />
        </MemoryRouter>
      );
    });
    const username = renderer.root.find(
      (node) => node.type === 'input' && node.props.name === 'usernameInput'
    );
    expect(username.props.defaultValue).toBe(moveUserId);
    expect(username.props.value).toBeUndefined();
    expect(username.props.readOnly).toBeFalsy();
    await act(async () => {
      renderer.root.findByType('form').props.onSubmit({
        preventDefault: () => undefined,
        target: { usernameInput: { value: submittedUserId }, passwordInput: { value: 'invented' } },
      });
    });
    if (mode === 'verified move') {
      expect(resolveMatrixIdHomeserver).not.toHaveBeenCalled();
    } else {
      expect(resolveMatrixIdHomeserver).toHaveBeenCalledWith(
        submittedUserId,
        baseUrl,
        expect.any(Function)
      );
    }
    expect(login).toHaveBeenCalledWith(
      mode === 'verified move' ? baseUrl : 'https://resolved.example.org',
      expect.objectContaining({ identifier: { type: 'm.id.user', user: submittedUserId } })
    );
    act(() => renderer.unmount());
  }
);
