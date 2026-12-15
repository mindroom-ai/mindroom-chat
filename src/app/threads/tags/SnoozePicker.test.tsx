// @vitest-environment jsdom
import React, { act } from 'react';
import { fireEvent, screen, within } from '@testing-library/react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import { SnoozePicker } from './SnoozePicker';

vi.mock('folds', async (original) => ({
  ...(await original<typeof import('folds')>()),
  PopOut: ({ content, children }: { content: React.ReactNode; children?: React.ReactNode }) => (
    <>
      {children}
      {content}
    </>
  ),
}));
// jsdom lays nothing out, so focus-trap would find no tabbable node. The options the menu gives
// it are kept, to check what Escape and a click outside would do.
type TrapOptions = {
  onDeactivate?: () => void;
  escapeDeactivates?: (event: KeyboardEvent) => boolean;
  clickOutsideDeactivates?: () => boolean;
};
const trap = vi.hoisted(() => ({ options: undefined as TrapOptions | undefined }));
vi.mock('focus-trap-react', () => ({
  FocusTrap: ({
    children,
    focusTrapOptions,
  }: {
    children: React.ReactNode;
    focusTrapOptions?: TrapOptions;
  }) => {
    trap.options = focusTrapOptions;
    return children;
  },
}));

const FRIDAY_AFTERNOON = new Date(2026, 10, 13, 15, 30);

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([
    new DOMRect(),
  ] as unknown as DOMRectList);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(FRIDAY_AFTERNOON);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const renderPicker = (screenSize: ScreenSize = ScreenSize.Desktop, written = true) => {
  const onPick = vi.fn(async (_until: Date) => written);
  const onClose = vi.fn();
  act(() =>
    root.render(
      <ScreenSizeProvider value={screenSize}>
        <SnoozePicker
          anchor={{ x: 0, y: 0, width: 0, height: 0 }}
          onPick={onPick}
          onClose={onClose}
        />
      </ScreenSizeProvider>
    )
  );
  return { onPick, onClose };
};

const option = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"], button')].find((node) =>
    node.textContent?.startsWith(label)
  );

const chooseDateTime = (day: string, time: string) => {
  const trigger = screen.getByRole('button', { name: 'Pick date and time' });
  fireEvent.click(trigger);
  const picker = within(screen.getByRole('dialog', { name: 'Pick date and time' }));
  fireEvent.click(picker.getByRole('button', { name: day }));
  fireEvent.change(picker.getByRole('textbox', { name: 'Time' }), { target: { value: time } });
  fireEvent.click(picker.getByRole('button', { name: 'Apply' }));
};

describe('SnoozePicker', () => {
  it('picks a preset', () => {
    const { onPick, onClose } = renderPicker();

    expect(document.querySelector('[role="menu"]')?.getAttribute('aria-label')).toBe(
      'Snooze until'
    );
    const labels = [...document.querySelectorAll('[role="menuitemradio"]')].map(
      (node) => node.textContent
    );
    const expected = [
      'In 1 hour',
      'In 3 hours',
      'Tomorrow 09:00',
      'Next Monday 09:00',
      'Pick date and time',
    ];
    expect(labels).toHaveLength(expected.length);
    expected.forEach((label, index) => expect(labels[index]?.startsWith(label)).toBe(true));
    // Each preset shows the time it picks.
    expect(option('In 1 hour')?.querySelector('[data-choice-detail]')?.textContent).toBe(
      new Intl.DateTimeFormat('en', {
        weekday: 'short',
        hour: 'numeric',
        minute: '2-digit',
      }).format(new Date(2026, 10, 13, 16, 30))
    );

    act(() => option('Tomorrow 09:00')?.click());

    expect(onPick).toHaveBeenCalledOnce();
    expect(onPick).toHaveBeenCalledWith(new Date(2026, 10, 14, 9, 0));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('picks a custom time and refuses a past one', () => {
    const { onPick, onClose } = renderPicker();

    act(() => option('Pick date and time')?.click());
    expect(onClose).not.toHaveBeenCalled();
    const confirm = () => document.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(confirm()?.disabled).toBe(true);

    chooseDateTime('November 13, 2026', '1500');
    expect(confirm()?.disabled).toBe(true);
    expect(confirm()?.textContent).toBe('Pick a time in the future');
    act(() => confirm()?.form?.requestSubmit());
    expect(onPick).not.toHaveBeenCalled();

    chooseDateTime('November 20, 2026', '14:45');
    expect(confirm()?.disabled).toBe(false);
    expect(confirm()?.textContent).toBe('Snooze');
    act(() => confirm()?.click());

    expect(onPick).toHaveBeenCalledOnce();
    expect(onPick).toHaveBeenCalledWith(new Date(2026, 10, 20, 14, 45));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes from Cancel in the custom time dialog', () => {
    const { onPick, onClose } = renderPicker();
    act(() => option('Pick date and time')?.click());
    act(() => option('Cancel')?.click());
    expect(onClose).toHaveBeenCalledOnce();
    expect(onPick).not.toHaveBeenCalled();
  });

  it('shows the presets and the custom time together in a content-sized phone sheet', () => {
    const { onPick, onClose } = renderPicker(ScreenSize.Mobile);

    const sheet = document.querySelector('[role="dialog"]');
    expect(sheet?.getAttribute('aria-label')).toBe('Snooze until');
    const modal = sheet?.querySelector<HTMLElement>(':scope > div');
    expect(modal?.style.height).toBe('auto');
    expect(modal?.style.maxHeight).toContain('var(--app-height');
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(screen.getByRole('button', { name: 'Pick date and time' })).toBeTruthy();

    act(() => option('In 3 hours')?.click());
    expect(onPick).toHaveBeenCalledWith(new Date(2026, 10, 13, 18, 30));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('stays open with the error when the snooze fails to save, and picks again', async () => {
    const { onPick, onClose } = renderPicker(ScreenSize.Desktop, false);
    expect(document.querySelector('[role="alert"]')).toBeNull();

    await act(async () => option('In 1 hour')?.click());
    expect(onPick).toHaveBeenCalledOnce();
    expect(document.querySelector('[role="menu"] [role="alert"]')?.textContent).toBe(
      'Could not complete this action. Please try again.'
    );
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => option('In 3 hours')?.click());
    expect(onPick).toHaveBeenCalledTimes(2);
  });

  it('stays put while a pick saves, and can be dismissed once it failed', async () => {
    let finish!: (written: boolean) => void;
    const onPick = vi.fn(() => new Promise<boolean>((resolve) => (finish = resolve)));
    const onClose = vi.fn();
    act(() =>
      root.render(
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <SnoozePicker
            anchor={{ x: 0, y: 0, width: 0, height: 0 }}
            onPick={onPick}
            onClose={onClose}
          />
        </ScreenSizeProvider>
      )
    );
    const escape = () => trap.options?.escapeDeactivates?.(new KeyboardEvent('keydown'));
    const clickOutside = () => trap.options?.clickOutsideDeactivates?.();
    expect(escape()).toBe(true);

    act(() => option('In 1 hour')?.click());
    expect(escape()).toBe(false);
    expect(clickOutside()).toBe(false);

    await act(async () => finish(false));
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    expect(escape()).toBe(true);
    expect(clickOutside()).toBe(true);
    act(() => trap.options?.onDeactivate?.());
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("leaves a failed preset's error behind on the way to the custom time", async () => {
    renderPicker(ScreenSize.Desktop, false);
    await act(async () => option('In 1 hour')?.click());
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    act(() => option('Pick date and time')?.click());
    expect(screen.getByRole('button', { name: 'Pick date and time' })).toBeTruthy();
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it('says the time has passed when it passes before it is confirmed', () => {
    const { onPick } = renderPicker();
    act(() => option('Pick date and time')?.click());
    chooseDateTime('November 13, 2026', '1532');
    const confirm = () => document.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(confirm()?.textContent).toBe('Snooze');

    vi.setSystemTime(new Date(2026, 10, 13, 15, 33));
    act(() => confirm()?.form?.requestSubmit());
    expect(onPick).not.toHaveBeenCalled();
    expect(confirm()?.textContent).toBe('Pick a time in the future');
    expect(confirm()?.disabled).toBe(true);
  });

  it('keeps a committed custom time available to retry after a failed save', async () => {
    const { onPick, onClose } = renderPicker(ScreenSize.Desktop, false);
    act(() => option('Pick date and time')?.click());
    chooseDateTime('November 20, 2026', '14:45');
    const snooze = screen.getByRole('button', { name: 'Snooze' });
    await act(async () => snooze.click());
    expect(screen.getByRole('alert')).toBeTruthy();
    onPick.mockResolvedValueOnce(true);
    await act(async () => snooze.click());
    expect(onPick.mock.calls).toEqual([
      [new Date(2026, 10, 20, 14, 45)],
      [new Date(2026, 10, 20, 14, 45)],
    ]);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('shows a failed save in the sheet on phones', async () => {
    renderPicker(ScreenSize.Mobile, false);
    await act(async () => option('In 3 hours')?.click());
    expect(document.querySelector('[role="dialog"] [role="alert"]')).not.toBeNull();
  });

  it('closes the sheet from its close button', () => {
    const { onPick, onClose } = renderPicker(ScreenSize.Mobile);
    act(() => document.querySelector<HTMLElement>('button[aria-label="Cancel"]')?.click());
    expect(onClose).toHaveBeenCalledOnce();
    expect(onPick).not.toHaveBeenCalled();
  });
});
