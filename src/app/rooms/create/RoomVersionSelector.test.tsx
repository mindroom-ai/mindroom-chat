import React from 'react';
import { act, create } from 'react-test-renderer';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { describe, expect, it, vi } from 'vitest';
import { RoomVersionSelector } from './RoomVersionSelector';

vi.mock('folds', async (importOriginal) => ({
  ...(await importOriginal<typeof import('folds')>()),
  Box: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Button: ({ children }: { children?: React.ReactNode }) => (
    <button type="button">{children}</button>
  ),
  Chip: ({ children }: { children?: React.ReactNode }) => <button type="button">{children}</button>,
  Icon: () => null,
  Icons: { ChevronBottom: 'down', ChevronTop: 'up' },
  Menu: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  PopOut: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  Text: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
}));

vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('../../ui/SettingTile', () => ({
  SettingTile: ({ title, after }: { title: string; after?: React.ReactNode }) => (
    <section data-title={title}>{after}</section>
  ),
}));
vi.mock('../../ui/SequenceCard', () => ({
  SequenceCard: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));

describe('RoomVersionSelector', () => {
  it('updates its setting title after a language change', async () => {
    const language = createInstance();
    await language.init({
      lng: 'en',
      fallbackLng: 'en',
      react: { useSuspense: false },
      resources: {
        en: { translation: { sharedUi: { roomVersionSelector: { version: 'Version' } } } },
        es: { translation: { sharedUi: { roomVersionSelector: { version: 'Versión' } } } },
      },
    });
    let renderer: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        <I18nextProvider i18n={language}>
          <RoomVersionSelector versions={['1']} value="1" onChange={() => undefined} />
        </I18nextProvider>
      );
    });

    expect(renderer!.root.findByType('section').props['data-title']).toBe('Version');
    await act(async () => {
      await language.changeLanguage('es');
    });
    expect(renderer!.root.findByType('section').props['data-title']).toBe('Versión');
  });
});
