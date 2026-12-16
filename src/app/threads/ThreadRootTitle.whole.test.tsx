// @vitest-environment jsdom
import { act, create } from 'react-test-renderer';
import { render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { applyAppTheme } from '../theme/appliedTheme';
import { LightTheme, resolveDeploymentThemes } from '../theme/useTheme';
import { ThreadRootTitle } from './ThreadRootTitle';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const shown = (renderer: ReturnType<typeof create>) =>
  renderer.root
    .findByProps({ 'data-thread-context-root-title': 'true' })
    .findAll((node) => typeof node.children[0] === 'string')
    .map((node) => node.children.join(''))
    .at(-1);

const defaultWidth = (candidate: string) => candidate.length * 10;
let measureWidth = defaultWidth;
// The component keeps the canvas context, so let the same stub model each test's font metrics.
const measuringContext = {
  font: '',
  measureText: (candidate: string) => ({ width: measureWidth(candidate) }),
} as unknown as CanvasRenderingContext2D;
const stubMeasureText = (width = defaultWidth) => {
  measureWidth = width;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(measuringContext);
};

it('marks the actual root-title element as editable so a header drag cannot start on it', () => {
  const props = { text: 'Paper workshop', whole: true };
  const { container, rerender } = render(<ThreadRootTitle {...props} />);
  const title = () => container.querySelector('[data-thread-context-root-title]');
  expect(title()?.hasAttribute('data-thread-title-edit')).toBe(false);
  rerender(<ThreadRootTitle {...props} onDoubleClick={vi.fn()} />);
  expect(title()?.hasAttribute('data-thread-title-edit')).toBe(true);
});

// A title its line cuts at a word, then shown whole on a phone at the same width (a layout switch
// that leaves the banner as wide as it was): the phone shows every word.
it('shows the whole title once whole, though its line had cut it at the same width', () => {
  const text = 'Notes from the upload review of the second floor';
  stubMeasureText();
  const createNodeMock = () => {
    const span = document.createElement('span');
    Object.defineProperty(span, 'scrollWidth', { value: text.length * 10 });
    Object.defineProperty(span, 'clientWidth', { value: 200 });
    return span;
  };

  let renderer!: ReturnType<typeof create>;
  act(() => {
    renderer = create(<ThreadRootTitle text={text} />, { createNodeMock });
  });
  expect(shown(renderer)).toBe('Notes from the…');

  act(() => renderer.update(<ThreadRootTitle text={text} whole />));
  expect(shown(renderer)).toBe(text);
});

const mountResizable = (initialText: string, initialWidth: number, widthOf = defaultWidth) => {
  vi.useFakeTimers();
  let notifyResize: (() => void) | undefined;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        notifyResize = callback;
      }

      observe() {}

      disconnect() {
        notifyResize = undefined;
      }
    }
  );
  stubMeasureText(widthOf);

  let text = initialText;
  let rowWidth = initialWidth;
  let fitReads = 0;
  const row = document.createElement('div');
  Object.defineProperty(row, 'clientWidth', { get: () => rowWidth });
  const createNodeMock = () => {
    const span = document.createElement('span');
    Object.defineProperty(span, 'scrollWidth', {
      get: () => {
        fitReads += 1;
        return widthOf(text);
      },
    });
    Object.defineProperty(span, 'clientWidth', { get: () => rowWidth });
    row.append(span);
    return span;
  };
  let renderer!: ReturnType<typeof create>;
  act(() => {
    renderer = create(<ThreadRootTitle text={text} />, { createNodeMock });
  });
  return {
    renderer,
    get fitReads() {
      return fitReads;
    },
    resetFitReads: () => {
      fitReads = 0;
    },
    setWidth: (next: number) => {
      rowWidth = next;
    },
    resizeTo: (next: number) => {
      rowWidth = next;
      act(() => notifyResize?.());
    },
    update: (nextText: string, whole?: boolean) => {
      text = nextText;
      act(() => renderer.update(<ThreadRootTitle text={nextText} whole={whole} />));
    },
  };
};

it('refits a desktop title when its body font changes at the same row width', () => {
  const title = 'Notes from the upload review of the second floor';
  const custom = (body: string) =>
    resolveDeploymentThemes({ customTheme: { fonts: { body } } }).customTheme;
  const narrow = custom('Narrow Font');
  const wide = custom('Wide Font');
  if (!narrow || !wide) throw new Error('Expected valid custom themes');
  const widthOf = (candidate: string): number => {
    const font = document.documentElement.style.getPropertyValue('--font-body');
    if (font === 'Narrow Font') return candidate.length * 4;
    if (font === 'Wide Font') return candidate.length * 15;
    return defaultWidth(candidate);
  };
  const { renderer } = mountResizable(title, 200, widthOf);
  try {
    expect(shown(renderer)).toBe('Notes from the…');
    act(() => applyAppTheme(narrow));
    expect(shown(renderer)).toBe(title);
    act(() => applyAppTheme(wide));
    expect(shown(renderer)).toBe('Notes from…');
    act(() => applyAppTheme(LightTheme));
    expect(shown(renderer)).toBe('Notes from the…');
  } finally {
    act(() => renderer.unmount());
    applyAppTheme(LightTheme);
  }
});

it('refits after the bundled font loads without another theme or width change', () => {
  const title = 'Notes from the upload review of the second floor';
  const custom = resolveDeploymentThemes({
    customTheme: { fonts: { body: 'Georgia, serif' } },
  }).customTheme;
  if (!custom) throw new Error('Expected a valid custom theme');
  const fonts = new EventTarget();
  const original = Object.getOwnPropertyDescriptor(document, 'fonts');
  Object.defineProperty(document, 'fonts', { configurable: true, value: fonts });
  applyAppTheme(custom);
  let glyphWidth = 4;
  const { renderer } = mountResizable(title, 200, (candidate) => candidate.length * glyphWidth);
  try {
    expect(shown(renderer)).toBe(title);
    glyphWidth = 10;
    act(() => applyAppTheme(LightTheme));
    expect(shown(renderer)).toBe('Notes from the…');

    glyphWidth = 8;
    act(() => {
      fonts.dispatchEvent(new Event('loadingdone'));
    });
    expect(shown(renderer)).toBe('Notes from the upload…');
  } finally {
    act(() => renderer.unmount());
    applyAppTheme(LightTheme);
    if (original) Object.defineProperty(document, 'fonts', original);
    else Reflect.deleteProperty(document, 'fonts');
  }
});

it('coalesces rapid row resizes into one re-fit after settling', () => {
  const host = mountResizable('Notes from the upload review of the second floor', 240);
  expect(shown(host.renderer)).toBe('Notes from the upload…');
  host.resetFitReads();

  for (const nextWidth of [220, 190, 160, 130]) {
    host.resizeTo(nextWidth);
    act(() => {
      vi.advanceTimersByTime(40);
    });
  }
  expect(host.fitReads).toBe(0);
  expect(shown(host.renderer)).toBe('Notes from the upload…');

  act(() => {
    vi.advanceTimersByTime(60);
  });
  expect(host.fitReads).toBe(1);
  expect(shown(host.renderer)).toBe('Notes from…');
  act(() => host.renderer.unmount());
});

it('re-measures after returning from whole mode at a new width and re-fits wide first words', () => {
  const title = 'Notes from the upload review of the second floor';
  const host = mountResizable(title, 130);
  expect(shown(host.renderer)).toBe('Notes from…');

  host.update(title, true);
  expect(shown(host.renderer)).toBe(title);
  // Row grows while ResizeObserver is disconnected in whole mode.
  host.setWidth(240);
  host.update(title, false);
  expect(shown(host.renderer)).toBe('Notes from the upload…');

  act(() => host.renderer.unmount());

  const wideFirstWord = 'Supercalifragilistic expialidocious';
  const wideHost = mountResizable(wideFirstWord, 150);
  expect(shown(wideHost.renderer)).toBe(wideFirstWord);

  wideHost.resizeTo(220);
  act(() => {
    vi.advanceTimersByTime(100);
  });
  expect(shown(wideHost.renderer)).toBe('Supercalifragilistic…');
  act(() => wideHost.renderer.unmount());
});
