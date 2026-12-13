import React from 'react';
import { act, create } from 'react-test-renderer';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { describe, expect, it, vi } from 'vitest';
import { MessageReadReceiptItem, MessageSourceCodeItem } from './MessageInspectionActions';

vi.mock('folds', () => ({
  as:
    (render: (props: object, ref: React.Ref<unknown>) => React.ReactNode) =>
    ({ ref, ...props }: { ref?: React.Ref<unknown> } & Record<string, unknown>) =>
      render(props, ref ?? null),
  Icon: () => null,
  Icons: { BlockCode: 'code', CheckTwice: 'read' },
  MenuItem: ({ children, ref, ...props }: React.ComponentPropsWithRef<'button'>) => (
    <button ref={ref} type="button" {...props}>
      {children}
    </button>
  ),
  Modal: ({
    children,
    role,
    appearance,
    'aria-modal': ariaModal,
    'aria-label': ariaLabel,
  }: React.HTMLAttributes<HTMLDivElement> & { appearance?: string }) => (
    <div role={role} aria-modal={ariaModal} aria-label={ariaLabel} data-appearance={appearance}>
      {children}
    </div>
  ),
  Overlay: ({ open, children }: { open: boolean; children?: React.ReactNode }) =>
    open ? <div>{children}</div> : null,
  OverlayBackdrop: () => null,
  OverlayCenter: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  PopOutContainerProvider: ({ children }: { children: React.ReactNode }) => children,
  Text: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
}));

vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('./viewers/EventSourceViewer', () => ({
  EventSourceViewer: ({ name }: { name: string }) => <div data-viewer-name={name} />,
}));
vi.mock('./EventReaders', () => ({ EventReaders: () => null }));
vi.mock('./styles.css', () => ({}));

describe('MessageSourceCodeItem', () => {
  it('opens a named modal dialog and updates its name and title after a language change', async () => {
    const language = createInstance();
    await language.init({
      lng: 'en',
      fallbackLng: 'en',
      react: { useSuspense: false },
      resources: {
        en: { translation: { sharedUi: { welcomePage: { sourceCode: 'Source Code' } } } },
        es: { translation: { sharedUi: { welcomePage: { sourceCode: 'Código fuente' } } } },
      },
    });
    const event = {
      event: { type: 'm.room.message', content: {} },
      getId: () => '$event',
      getType: () => 'm.room.message',
      isEncrypted: () => false,
      replacingEvent: () => undefined,
    };
    const room = { getTimelineForEvent: () => undefined };
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        <I18nextProvider i18n={language}>
          <MessageSourceCodeItem room={room as never} mEvent={event as never} />
        </I18nextProvider>
      );
    });

    const findDialog = () =>
      renderer.root.find((node) => node.type === 'div' && node.props.role === 'dialog');

    expect(
      renderer.root.findAll((node) => node.type === 'div' && node.props.role === 'dialog')
    ).toHaveLength(0);
    await act(() => renderer.root.findByType('button').props.onClick());
    expect(findDialog().props['aria-modal']).toBe('true');
    expect(findDialog().props['aria-label']).toBe('Source Code');
    expect(findDialog().findByProps({ 'data-appearance': 'plain' })).toBeDefined();
    expect(findDialog().findByProps({ 'data-viewer-name': 'Source Code' })).toBeDefined();
    await act(async () => {
      await language.changeLanguage('es');
    });
    expect(findDialog().props['aria-modal']).toBe('true');
    expect(findDialog().props['aria-label']).toBe('Código fuente');
    expect(findDialog().findByProps({ 'data-viewer-name': 'Código fuente' })).toBeDefined();
  });
});

describe('MessageReadReceiptItem', () => {
  it('opens a modal dialog named after its menu entry', async () => {
    const language = createInstance();
    await language.init({
      lng: 'en',
      fallbackLng: 'en',
      react: { useSuspense: false },
      resources: {
        en: { translation: { sharedUi: { eventReaders: { readBy: 'Read by' } } } },
      },
    });
    const room = { getTimelineForEvent: () => undefined };
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        <I18nextProvider i18n={language}>
          <MessageReadReceiptItem room={room as never} eventId="$evt_receipts_1" />
        </I18nextProvider>
      );
    });

    const button = renderer.root.findByType('button');
    expect(button.findByType('span').children).toEqual(['Read by']);
    await act(() => button.props.onClick());
    const dialog = renderer.root.find(
      (node) => node.type === 'div' && node.props.role === 'dialog'
    );
    expect(dialog.props['aria-modal']).toBe('true');
    expect(dialog.props['aria-label']).toBe('Read by');
    expect(dialog.findAllByProps({ 'data-appearance': 'plain' })).toHaveLength(0);
  });
});
