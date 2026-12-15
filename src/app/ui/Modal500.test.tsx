// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { Modal500 } from './Modal500';

vi.mock('./Modal500.css', () => ({
  SafeOverlayCenter: 'center-safe',
  PhoneInsetOverlayCenter: 'center-phone-inset',
  PhoneOverlayCenter: 'center-phone-fill',
  PhoneModal: 'modal-phone-fill',
  WithNestedPicker: 'modal-with-nested-picker',
}));
vi.unmock('./glass/GlassPrimitives');
vi.mock('focus-trap-react', async (importOriginal) => {
  const { FocusTrap } = await importOriginal<typeof import('focus-trap-react')>();
  return {
    // Layout-only tests skip the trap. The focus test must ignore jsdom's missing layout.
    FocusTrap: (props: React.ComponentProps<typeof FocusTrap>) =>
      props.focusTrapOptions?.initialFocus ? (
        <FocusTrap
          {...props}
          focusTrapOptions={{
            ...props.focusTrapOptions,
            delayInitialFocus: false,
            tabbableOptions: { displayCheck: 'none' },
          }}
        />
      ) : (
        props.children
      ),
  };
});

const open = (screenSize: ScreenSize, fillPhoneScreen?: boolean) => {
  render(
    <ScreenSizeProvider value={screenSize}>
      <Modal500 requestClose={vi.fn()} fillPhoneScreen={fillPhoneScreen}>
        <h2>Settings</h2>
        <button type="button">Close</button>
      </Modal500>
    </ScreenSizeProvider>
  );
  const dialog = screen.getByRole('dialog');
  return { dialog, center: dialog.parentElement as HTMLElement };
};

afterEach(cleanup);

describe('Modal500', () => {
  it('keeps focus inside a dialog when all actions become disabled', () => {
    const requestClose = vi.fn();
    const content = (busy: boolean) => (
      <ScreenSizeProvider value={ScreenSize.Desktop}>
        <button type="button">Outside</button>
        <Modal500 requestClose={requestClose} focusDialog closeDisabled={busy}>
          <h2>Pairing request</h2>
          <button type="button" disabled={busy}>
            Allow
          </button>
        </Modal500>
      </ScreenSizeProvider>
    );
    const { rerender } = render(content(false));
    const dialog = screen.getByRole('dialog');
    expect(document.activeElement).toBe(dialog);
    screen.getByRole('button', { name: 'Allow' }).focus();

    rerender(content(true));
    screen.getByRole('button', { name: 'Outside' }).focus();
    expect(document.activeElement).toBe(dialog);
    fireEvent.keyDown(document.activeElement ?? dialog, { key: 'Tab' });
    expect(document.activeElement).toBe(dialog);
    expect(requestClose).not.toHaveBeenCalled();
  });

  it('offers a notice place inside the dialog, after its content', () => {
    const { dialog } = open(ScreenSize.Desktop);
    // Inside, the focus the dialog holds reaches a notice; last, its first control stays first.
    expect(dialog.lastElementChild?.getAttribute('aria-live')).toBe('polite');
  });
});

describe('Modal500 on phones', () => {
  it('keeps a margin around the dialog unless asked to fill the screen', () => {
    const { dialog, center } = open(ScreenSize.Mobile);
    expect(center.className).toContain('center-phone-inset');
    expect(center.className).not.toContain('center-phone-fill');
    expect(dialog.className).toContain('glass-dense-over-backdrop');
    expect(dialog.className).not.toContain('modal-phone-fill');
  });

  it('fills the screen with fillPhoneScreen', () => {
    const { dialog, center } = open(ScreenSize.Mobile, true);
    expect(center.className).toContain('center-phone-fill');
    expect(dialog.className).toContain('modal-phone-fill');
  });

  it('floats centered on larger screens either way', () => {
    for (const fill of [false, true]) {
      const { dialog, center } = open(ScreenSize.Desktop, fill);
      expect(center.className).toContain('center-safe');
      expect(dialog.className).not.toContain('modal-phone-fill');
      expect(dialog.getAttribute('aria-labelledby')).toBeTruthy();
      cleanup();
    }
  });
});
