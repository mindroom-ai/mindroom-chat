// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useShortcut } from '../../shortcuts/useShortcut';
import { ShortcutRoot } from './ShortcutRoot';

vi.mock('./ShortcutHelpDialog', () => ({ ShortcutHelpDialog: () => null }));
vi.mock('./ShortcutHints', () => ({ ShortcutHints: () => null, useShortcutHintHold: () => false }));
vi.mock('../../composer/voiceHoldShortcut', () => ({ useVoiceHoldShortcut: () => undefined }));
afterEach(cleanup);

function Pane({
  covered,
  children,
  timelineChildren,
}: {
  covered?: boolean;
  children?: ReactNode;
  timelineChildren: ReactNode;
}) {
  return (
    <div data-conversation-pane={covered ? 'inactive' : 'active'}>
      <div>
        <div data-message-scrollport="" tabIndex={-1}>
          {timelineChildren}
        </div>
      </div>
      {children}
    </div>
  );
}

function Suggested({ name, choose }: { name: string; choose?: () => void }) {
  return (
    <section aria-label={name} data-question-answerable="">
      <button type="button" aria-pressed={false}>
        Other {name}
      </button>
      {choose && (
        <button type="button" aria-pressed={false} data-question-recommended="" onClick={choose}>
          {name}
        </button>
      )}
    </section>
  );
}

const enter = (init?: KeyboardEventInit) =>
  fireEvent.keyDown(document.activeElement!, {
    key: 'Enter',
    ctrlKey: true,
    cancelable: true,
    ...init,
  });

function mockReadingLayout() {
  const width = vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(800);
  const height = vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(600);
  const rects = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: Element
  ) {
    if (this.hasAttribute('data-message-scrollport')) return new DOMRect(0, 0, 500, 400);
    if (this.closest('[data-offscreen]')) return new DOMRect(0, 600, 100, 40);
    return new DOMRect(12, 40, 100, 40);
  });
  const hit = vi.fn<() => Element | null>();
  document.elementFromPoint = hit;
  return {
    hit,
    restore: () => {
      [width, height, rects].forEach((mock) => mock.mockRestore());
      Reflect.deleteProperty(document, 'elementFromPoint');
    },
  };
}

it.each(['Linux', 'MacIntel'])(
  'answers from an open thread’s auto-focused idle composer on %s',
  (os) => {
    const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue(os);
    const { hit, restore } = mockReadingLayout();
    const choose = vi.fn();
    const { container } = render(
      <>
        <ShortcutRoot />
        <Pane timelineChildren={<Suggested name="Green" choose={choose} />}>
          <div data-question-composer="idle">
            <div contentEditable data-slate-editor="true" role="textbox" />
          </div>
        </Pane>
      </>
    );
    const composer = screen.getByRole('textbox');
    const chord = { metaKey: os === 'MacIntel', ctrlKey: os !== 'MacIntel' };
    try {
      hit.mockReturnValue(screen.getByText('Green'));
      composer.focus();
      expect(enter({ ...chord, repeat: true })).toBe(true);
      expect(enter({ ...chord, isComposing: true })).toBe(true);
      expect(enter({ ...chord, altKey: true })).toBe(true);
      expect(choose).not.toHaveBeenCalled();
      expect(enter(chord)).toBe(false);
      expect(choose).toHaveBeenCalledOnce();
      expect(document.activeElement).toBe(composer);

      composer.textContent = 'draft';
      expect(enter(chord)).toBe(true);
      composer.textContent = '';
      const root = composer.parentElement!;
      root.dataset.questionComposer = 'send';
      expect(enter(chord)).toBe(true);
      root.dataset.questionComposer = 'busy';
      container.querySelector<HTMLElement>('[data-message-scrollport]')!.focus();
      expect(enter(chord)).toBe(true); // Unfocused staged draft in this pane.
      root.dataset.questionComposer = 'idle';
      expect(choose).toHaveBeenCalledOnce();
    } finally {
      restore();
      platform.mockRestore();
    }
  }
);

it('answers while reading a message row, but not from its nested controls', () => {
  const { hit, restore } = mockReadingLayout();
  const choose = vi.fn();
  const { container } = render(
    <>
      <ShortcutRoot />
      <Pane
        timelineChildren={
          <div data-message-reading-row="" tabIndex={0}>
            <span>Which color?</span>
            <button type="button">Message menu</button>
            <Suggested name="Green" choose={choose} />
          </div>
        }
      />
    </>
  );
  const row = container.querySelector<HTMLElement>('[data-message-reading-row]')!;
  const menu = screen.getByText('Message menu');
  try {
    hit.mockReturnValue(screen.getByText('Green'));
    row.focus();
    expect(enter()).toBe(false);
    row.blur();
    // In WebKit the click can leave focus on body even though the pointer was in the row.
    fireEvent.pointerDown(screen.getByText('Which color?'));
    expect(enter()).toBe(false);
    fireEvent.pointerDown(menu);
    expect(enter()).toBe(true);
    menu.focus();
    expect(enter()).toBe(true);
    expect(choose).toHaveBeenCalledTimes(2);
  } finally {
    restore();
  }
});

it('uses the reading pane only, never another pane or a covered, ambiguous or offscreen question', () => {
  const { hit, restore } = mockReadingLayout();
  const first = vi.fn();
  const beside = vi.fn();
  const open = vi.fn(() => false);
  function Cards({
    multiple,
    covered,
    approval,
  }: {
    multiple?: boolean;
    covered?: boolean;
    approval?: boolean;
  }) {
    useShortcut(
      'openThreadBeside',
      () => document.activeElement?.textContent === 'Compact card' && open()
    );
    return (
      <>
        <ShortcutRoot />
        <Pane
          timelineChildren={
            <>
              <Suggested name="Green" choose={first} />
              {multiple && <Suggested name="Regular question" />}
            </>
          }
        >
          {approval && (
            <div data-approvals-bar="">
              <button type="button">Review approval</button>
            </div>
          )}
        </Pane>
        <Pane covered={covered} timelineChildren={<Suggested name="Orange" choose={beside} />} />
        <button type="button">Compact card</button>
      </>
    );
  }
  const { container, rerender } = render(<Cards />);
  const viewport = (n: number) =>
    container.querySelectorAll<HTMLElement>('[data-message-scrollport]')[n]!;
  const green = screen.getByText('Green');
  // Leave the chord to Open beside on a Compact card; the following presses see it decline.
  try {
    screen.getByText('Compact card').focus();
    open.mockReturnValueOnce(true);
    expect(enter()).toBe(false);
    expect(open).toHaveBeenCalledOnce();
    expect(enter()).toBe(true);
    expect(first).not.toHaveBeenCalled();
    expect(beside).not.toHaveBeenCalled();

    hit.mockReturnValue(green);
    viewport(0).focus();
    expect(enter()).toBe(false);
    expect(first).toHaveBeenCalledOnce();
    viewport(1).focus();
    expect(enter()).toBe(true); // Hit-testing sees the wrong pane, with no fallback to Green.
    hit.mockReturnValue(screen.getByText('Orange'));
    viewport(1).blur();
    expect(enter()).toBe(false); // Body borrows the last used pane, not the first pane in DOM order.
    expect(beside).toHaveBeenCalledOnce();
    fireEvent.pointerDown(screen.getByText('Compact card'));
    expect(enter()).toBe(true); // Outside clicks on WebKit do not borrow the last pane.

    rerender(<Cards approval />);
    viewport(0).focus();
    expect(enter()).toBe(true);
    screen.getByText('Review approval').focus();
    expect(enter()).toBe(true);
    rerender(<Cards multiple covered />);
    viewport(1).focus();
    expect(enter()).toBe(true);
    viewport(0).focus();
    hit.mockReturnValue(green);
    expect(enter()).toBe(true); // Even a question with no recommendation makes a choice ambiguous.
    screen.getByText('Other Green').focus();
    expect(enter()).toBe(false);
    expect(first).toHaveBeenCalledTimes(2);

    const recommendation = green.closest('button')!;
    recommendation.disabled = true;
    expect(enter()).toBe(true);
    recommendation.disabled = false;
    green.closest('section')!.setAttribute('data-offscreen', '');
    expect(enter()).toBe(true);
    const dialog = render(<div role="dialog" />);
    green.closest('section')!.removeAttribute('data-offscreen');
    expect(enter()).toBe(true);
    dialog.unmount();
    expect(first).toHaveBeenCalledTimes(2);
    expect(beside).toHaveBeenCalledOnce();
  } finally {
    restore();
  }
});
