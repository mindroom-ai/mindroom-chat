// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { getDefaultStore } from 'jotai';
import { createClient, Room } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { downloadCachedAttachment } from '../event-store/cache/attachmentRepository';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { HTML_ATTACHMENT_CLOSE_MESSAGE } from '../messages/canvas/canvasDocument';
import { describeAttachment, type DockedAttachmentKind } from '../messages/viewers/attachmentDock';
import {
  conversationKey,
  conversationPanelsAtom,
  useConversationPanel,
} from '../navigation/conversationPanels';
import { AttachmentSidePanel } from './AttachmentSidePanel';
import { useAttachmentTabs } from './useAttachmentTabs';

vi.mock('../event-store/cache/attachmentRepository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../event-store/cache/attachmentRepository')>()),
  downloadCachedAttachment: vi.fn(),
}));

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
const csv = file('csv', 'fixture.csv');

function Panel({ folded = false }: { folded?: boolean }) {
  const [panel, update] = useConversationPanel(
    client.getSafeUserId(),
    conversationKey(room.roomId)
  );
  const tabs = useAttachmentTabs(room, panel, update);
  return (
    <MatrixClientProvider value={client}>
      {[pdf, html, text, csv].map((item) => (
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
  getDefaultStore().set(conversationPanelsAtom, {});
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

it('middle-click closes active, background and last tabs without activating the background tab', () => {
  render(<Panel folded />);
  dock(text.name);
  dock(html.name);
  dock(pdf.name);
  const auxClick = (target: HTMLElement, button: number) =>
    fireEvent(target, new MouseEvent('auxclick', { bubbles: true, cancelable: true, button }));

  fireEvent.keyDown(tab(pdf.name), { key: 'Home' });
  for (const button of [0, 2]) {
    expect(fireEvent.mouseDown(tab(pdf.name), { button })).toBe(true);
    expect(auxClick(tab(pdf.name), button)).toBe(true);
  }
  expect(fireEvent.mouseDown(tab(text.name), { button: 1 })).toBe(false);
  selected(text.name);
  expect(auxClick(tab(text.name), 1)).toBe(false);
  selected(html.name);

  const survivor = tab(html.name);
  expect(auxClick(screen.getByRole('button', { name: `Close ${pdf.name}` }), 1)).toBe(false);
  expect(screen.getAllByRole('tab')).toEqual([survivor]);
  selected(html.name);
  expect(auxClick(survivor, 1)).toBe(false);
  expect(screen.queryByRole('tablist')).toBeNull();
});

it('offers only the frame close for one tab and also offers individual closes for several', () => {
  render(<Panel folded />);
  dock(text.name);
  const closeButtons = () => screen.getAllByRole('button', { name: /^Close / });
  const frameClose = screen.getByRole('button', { name: `Close ${text.name}` });
  expect(closeButtons()).toEqual([frameClose]);
  dock(html.name);
  expect(closeButtons()).toHaveLength(3);
  expect(screen.getByRole('button', { name: 'Close all attachments' })).toBe(frameClose);
  fireEvent.click(frameClose);
  expect(screen.queryByRole('tablist')).toBeNull();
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

it('keeps the structured attachment mode per docked tab and caps its download before decoding', async () => {
  vi.mocked(downloadCachedAttachment).mockImplementation(
    async (_client, source) =>
      new NodeBlob([
        source.mxcUri.endsWith('.csv') ? 'name,score\r\nLemon,4' : 'Notes',
      ]) as unknown as Blob
  );
  render(<Panel />);
  dock(csv.name);
  await screen.findByRole('table', { name: csv.name });
  expect(downloadCachedAttachment).toHaveBeenLastCalledWith(client, expect.anything(), {
    signal: expect.any(AbortSignal),
    maxBytes: 10 * 1024 * 1024,
  });
  const rawTab = () => screen.getByRole('tab', { name: 'Raw' });
  fireEvent.click(rawTab());
  expect(screen.getByText(/Lemon,4/)).toBeTruthy();
  dock(text.name);
  await screen.findByText('Notes');
  fireEvent.click(tab(csv.name));
  await screen.findByText(/Lemon,4/);
  expect(rawTab().getAttribute('aria-selected')).toBe('true');
  expect(screen.queryByRole('table')).toBeNull();
  expect(tab(csv.name).id).not.toContain('mxc');
});
