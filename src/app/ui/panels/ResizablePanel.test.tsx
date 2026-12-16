// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PanelFrameProvider } from './panelFrameContext';
import { ResizablePanel } from './ResizablePanel';

const key = 'test.panel.width';
afterEach(() => {
  cleanup();
  localStorage.removeItem(key);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('Home persists the legacy panel minimum without its visual strip', () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(900);
  render(
    <PanelFrameProvider value={{ label: 'Test panel', layout: 'beside', setLayout: vi.fn() }}>
      <ResizablePanel openStrip storageKey={key} resizeLabel="Resize panel" testId="test-panel">
        Test contents
      </ResizablePanel>
    </PanelFrameProvider>
  );
  const splitter = screen.getByRole('separator');
  fireEvent.keyDown(splitter, { key: 'Home' });
  expect(localStorage.getItem(key)).toBe('200');
  expect(splitter.getAttribute('aria-valuenow')).toBe('240');
});
