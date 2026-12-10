import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, create } from 'react-test-renderer';
import { WelcomePage } from './WelcomePage';
import { useClientConfig } from '../config/useClientConfig';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
vi.mock('folds', async () => {
  const reactModule = await import('react');

  return {
    Box: ({ children, ...props }: { children?: React.ReactNode; [key: string]: unknown }) =>
      reactModule.createElement('div', props, children),
    Button: ({
      before,
      children,
      ...props
    }: {
      before?: React.ReactNode;
      children?: React.ReactNode;
      [key: string]: unknown;
    }) => reactModule.createElement('a', props, before, children),
    color: { Primary: { Main: 'primary' } },
    config: {
      space: {
        S400: '16px',
        S700: '28px',
      },
    },
    Icon: (props: { [key: string]: unknown }) => reactModule.createElement('icon', props),
    Icons: {
      Code: () => null,
      Info: () => null,
      Play: () => null,
    },
    Text: ({ children, ...props }: { children?: React.ReactNode; [key: string]: unknown }) =>
      reactModule.createElement('span', props, children),
    toRem: (value: number) => `${value / 16}rem`,
  };
});

vi.mock('../ui/page/Page', async () => {
  const reactModule = await import('react');
  const passthrough = ({
    children,
    ...props
  }: {
    children?: React.ReactNode;
    [key: string]: unknown;
  }) => reactModule.createElement('section', props, children);

  return {
    Page: passthrough,
    PageHero: passthrough,
    PageHeroSection: passthrough,
  };
});

vi.mock('../sidebar/home/homeAgents', () => ({ useHomeAgents: vi.fn(() => []) }));
vi.mock('./HomeAsk', () => ({ HomeAsk: () => null }));
vi.mock('./HomeRecentThreads', () => ({ HomeRecentThreads: () => null }));
vi.mock('../members/useUserProfile', () => ({ useUserProfile: () => ({ displayName: 'Ada' }) }));
vi.mock('./Home.css', () => ({
  Scroll: 'scroll',
  Column: 'column',
  Footer: 'footer',
}));
vi.mock('../account/verification/UnverifiedDeviceCard', () => ({
  UnverifiedDeviceCard: () => null,
}));
vi.mock('../account/onboarding/KeyBackupNudge', () => ({ KeyBackupNudge: () => null }));
vi.mock('../account/encryption/recoveryState', () => ({
  useRecoveryState: () => ({ kind: 'unknown' }),
}));
vi.mock('../config/useClientConfig', () => ({
  useClientConfig: vi.fn(),
}));

vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: vi.fn(),
}));

vi.mock('../local-mindroom/LocalMindroomSetup', () => ({ LocalMindroomSetup: () => null }));

const useClientConfigMock = vi.mocked(useClientConfig);

beforeEach(() => {
  vi.mocked(useMatrixClient).mockReturnValue({
    getSafeUserId: () => '@alice:mindroom.chat',
  } as unknown as ReturnType<typeof useMatrixClient>);
});

describe('WelcomePage', () => {
  it('renders the docs link when docsUrl is set', () => {
    useClientConfigMock.mockReturnValue({
      welcome: {
        docsUrl: 'https://docs.example.test',
        docsLabel: 'Docs',
        sourceUrl: 'https://source.example.test',
        sourceLabel: 'Source',
      },
    });

    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(React.createElement(WelcomePage));
    });

    const docsLinks = renderer.root.findAll(
      (node) => node.props?.href === 'https://docs.example.test'
    );
    expect(docsLinks.length).toBeGreaterThan(0);
  });

  it('does not render docs button when docsUrl is empty', () => {
    useClientConfigMock.mockReturnValue({
      welcome: {
        docsUrl: '',
        docsLabel: 'Docs',
        sourceUrl: 'https://source.example.test',
      },
    });

    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(React.createElement(WelcomePage));
    });

    const docsLinks = renderer.root.findAll(
      (node) => node.props?.href === 'https://docs.example.test'
    );
    expect(docsLinks.length).toBe(0);

    const emptyDocsLinks = renderer.root.findAll((node) => node.props?.href === '');
    expect(emptyDocsLinks.length).toBe(0);
  });
});
