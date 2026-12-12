// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createClient, Room } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { downloadCachedAttachment } from '../event-store/cache/attachmentRepository';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { HTML_ATTACHMENT_CLOSE_MESSAGE } from '../messages/canvas/canvasDocument';
import { describeAttachment, type DockedAttachmentKind } from '../messages/viewers/attachmentDock';
import { AttachmentSidePanel } from './AttachmentSidePanel';
import { useAttachmentTabs } from './useAttachmentTabs';

vi.mock('../event-store/cache/attachmentRepository', () => ({ downloadCachedAttachment: vi.fn() }));

const userId = '@reader:example.org';
const client = createClient({ baseUrl: 'https://example.org', userId });
const room = new Room('!room:example.org', client, userId);
const file = (kind: DockedAttachmentKind, name: string) =>
  describeAttachment(
    {
      url: `mxc://example.org/${name}`,
      mimeType: 'text/plain', // The PDF viewer must ignore this sender-declared type.
    },
    kind,
    name
  );
const pdf = file('pdf', 'fixture.pdf');
const html = file('html', 'fixture.html');
const text = file('text', 'fixture.txt');

function Panel({ folded = false }: { folded?: boolean }) {
  const tabs = useAttachmentTabs(client, userId, room);
  return (
    <MatrixClientProvider value={client}>
      {[pdf, html, text].map((item) => (
        <button type="button" key={item.name} onClick={() => tabs.dock(item)}>
          Dock {item.name}
        </button>
      ))}
      {tabs.activeTab && (
        <AttachmentSidePanel
          tabs={tabs.tabs}
          activeTab={tabs.activeTab}
          folded={folded}
          onSelect={tabs.select}
          onCloseTab={tabs.closeTab}
          onModeChange={tabs.setMode}
          onCloseAll={tabs.clearAll}
          onPopOut={tabs.popOutActive}
        />
      )}
    </MatrixClientProvider>
  );
}
const dock = (name: string) =>
  fireEvent.click(screen.getByRole('button', { name: `Dock ${name}` }));
const tab = (name: string) =>
  within(screen.getByRole('tablist', { name: 'Attachments' })).getByRole('tab', { name });
const selected = (name: string) => {
  expect(tab(name).getAttribute('aria-selected')).toBe('true');
  expect(tab(name).tabIndex).toBe(0);
  expect(document.activeElement).toBe(tab(name));
};

afterEach(() => {
  cleanup();
  document.documentElement.dir = '';
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it('keeps opaque IDs and roves focus with logical arrows, Home, End and adjacent closing', () => {
  vi.mocked(downloadCachedAttachment).mockImplementation(() => new Promise(() => undefined));
  render(<Panel />);
  dock(text.name);
  dock(html.name);
  dock(pdf.name);
  expect(tab(text.name).tabIndex).toBe(-1);
  expect(tab(html.name).id).not.toContain('mxc');
  expect(tab(html.name).getAttribute('aria-controls')).toBe(screen.getByRole('tabpanel').id);
  expect(tab(html.name).querySelector('button')).toBeNull();

  fireEvent.keyDown(tab(pdf.name), { key: 'Home' });
  selected(text.name);
  fireEvent.keyDown(tab(text.name), { key: 'ArrowRight' });
  selected(html.name);
  document.documentElement.dir = 'rtl';
  fireEvent.keyDown(tab(html.name), { key: 'ArrowRight' });
  selected(text.name);
  fireEvent.keyDown(tab(text.name), { key: 'ArrowRight' });
  selected(pdf.name);
  fireEvent.keyDown(tab(pdf.name), { key: 'ArrowLeft' });
  selected(text.name);
  fireEvent.keyDown(tab(text.name), { key: 'End' });
  selected(pdf.name);
  fireEvent.keyDown(tab(pdf.name), { key: 'Delete' });
  selected(html.name);
  fireEvent.click(screen.getByRole('button', { name: `Close ${html.name}` }));
  selected(text.name);
  fireEvent.keyDown(tab(text.name), { key: 'Backspace' });
  expect(screen.queryByRole('tablist', { name: 'Attachments' })).toBeNull();
});

it('releases active PDF URLs on tab switches and fold and does not close on Escape in HTML', async () => {
  const pdfUrl = 'blob:https://example.org/fixture';
  const create = vi.fn(() => pdfUrl);
  const revoke = vi.fn();
  vi.stubGlobal(
    'URL',
    class extends URL {
      static override createObjectURL = create;
      static override revokeObjectURL = revoke;
    }
  );
  vi.mocked(downloadCachedAttachment).mockImplementation(async (_client, source) =>
    source.mxcUri.endsWith('.pdf')
      ? new Blob(['%PDF-1.4'], { type: 'text/html' })
      : (new NodeBlob(['<h1>Example</h1>']) as unknown as Blob)
  );
  const { container, rerender } = render(<Panel />);
  const frameFor = (name: string) =>
    container.querySelector<HTMLIFrameElement>(`iframe[title="${name}"]`);
  dock(pdf.name);
  await waitFor(() =>
    expect(frameFor(pdf.name)?.getAttribute('src')).toContain(encodeURIComponent(pdfUrl))
  );
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ type: 'application/pdf' }));

  dock(html.name);
  await waitFor(() => expect(frameFor(html.name)).not.toBeNull());
  const frame = frameFor(html.name)!;
  expect(frameFor(pdf.name)).toBeNull();
  expect(revoke).toHaveBeenCalledExactlyOnceWith(pdfUrl);
  frame.focus();
  expect(document.activeElement).toBe(frame);
  await act(() =>
    window.dispatchEvent(
      new MessageEvent('message', {
        source: frame.contentWindow,
        origin: 'null',
        data: { type: HTML_ATTACHMENT_CLOSE_MESSAGE },
      })
    )
  );
  fireEvent.keyDown(tab(html.name), { key: 'Escape' });
  expect(frameFor(html.name)).toBe(frame);

  fireEvent.click(tab(pdf.name));
  await waitFor(() => expect(frameFor(pdf.name)).not.toBeNull());
  expect(frameFor(html.name)).toBeNull();
  rerender(<Panel folded />);
  expect(screen.queryByRole('tabpanel')).toBeNull();
  expect(revoke).toHaveBeenCalledTimes(2);
  expect(revoke).toHaveBeenLastCalledWith(pdfUrl);
});
