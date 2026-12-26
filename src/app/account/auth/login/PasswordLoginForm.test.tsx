// @vitest-environment jsdom
import { act, create } from 'react-test-renderer';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PasswordLoginForm } from './PasswordLoginForm';

vi.mock('./loginUtil', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./loginUtil')>()),
  useLoginComplete: vi.fn(),
  login: vi.fn(async () => {
    const { LoginError, LoginFailure } = await import('./loginUtil');
    throw new LoginFailure(LoginError.Forbidden);
  }),
}));
vi.mock('../../../config/useClientConfig', () => ({ useClientConfig: () => ({}) }));

describe('PasswordLoginForm', () => {
  afterEach(() => vi.unstubAllGlobals());
  it.each([false, true])(
    'offers reset and only prefills the desktop username (desktop=%s)',
    (desktop) => {
      vi.stubGlobal('mindroomDesktop', desktop ? {} : undefined);
      let renderer!: ReturnType<typeof create>;
      act(() => {
        renderer = create(
          <MemoryRouter initialEntries={['/login/example.org?account=opal']}>
            <PasswordLoginForm baseUrl="https://matrix.example.org" server="example.org" />
          </MemoryRouter>
        );
      });
      const texts = renderer.root
        .findAll((node) => typeof node.type === 'string')
        .flatMap((node) => node.children.filter((child) => typeof child === 'string'));
      expect(texts).toContain('Forgot Password?');
      const input = renderer.root
        .findAllByType('input')
        .find(({ props }) => props.name === 'usernameInput')!;
      expect(input.props.defaultValue).toBe(desktop ? 'opal' : undefined);
      expect(input.props.value).toBeUndefined();
    }
  );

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
