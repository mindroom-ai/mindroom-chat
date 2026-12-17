// @vitest-environment jsdom
import { type ComponentProps, useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { ClientConfigProvider } from '../config/useClientConfig';
import * as attachmentRepository from '../event-store/cache/attachmentRepository';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { getLongTextSource, hydrateLongTextSource } from '../matrix/protocol/longText';
import {
  createPasteMarker,
  formatPasteMarkerAsHtml,
  getPasteFileName,
  withPasteAttachmentMetadata,
} from '../matrix/protocol/pasteAttachmentMarker';
import { SUBMISSION_CONTENT_KEY, type SubmissionPart } from '../matrix/protocol/submission';
import { getEditedEvent, getLatestMessageContent } from '../matrix/room';
import { attachmentSendRows, EMPTY_ATTACHMENT_SEND_ROWS } from './attachmentSendRows';
import { TimelineMinimap as Rail, useTimelineMinimapInView } from './TimelineMinimap';
import * as css from './TimelineMinimap.css';
import {
  TIMELINE_MINIMAP_MAX_SLOTS,
  TimelineMinimapItem,
  deriveTimelineMinimapItems,
  resolveTimelineMinimapSlotIndex,
  resolveTimelineMinimapTopPercent,
} from './timelineMinimapViewModel';

beforeEach(() => {
  document.elementFromPoint = vi.fn<Document['elementFromPoint']>(() => null);
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(document, 'elementFromPoint');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const previewBodySelector = `.${css.MinimapPreviewBody.replaceAll(' ', '.')}`;

const ME = '@reader:example.org';
const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
const message = (id: string, content: Record<string, unknown>) =>
  new MatrixEvent({
    event_id: id,
    type: 'm.room.message',
    room_id: '!room:example.org',
    sender: ME,
    content: { msgtype: 'm.text', ...content },
  });
const item = (id: string, body: string): TimelineMinimapItem => ({
  id,
  bodyEvent: message(id, { body }),
});
const ITEMS = [item('$a', 'First turn'), item('$b', 'Second turn'), item('$c', 'Third turn')];
const makeItems = (count: number) =>
  Array.from({ length: count }, (_, index) => item(`$m${index}`, `Turn ${index + 1}`));

function TimelineMinimap(props: Omit<ComponentProps<typeof Rail>, 'getContent'>) {
  return (
    <MatrixClientProvider value={mx}>
      <ClientConfigProvider value={{ messageRendering: { linkFavicons: true } }}>
        <Rail
          {...props}
          getContent={(event) =>
            getLatestMessageContent(event, getEditedEvent(event.getId()!, event, undefined))
          }
        />
      </ClientConfigProvider>
    </MatrixClientProvider>
  );
}

const mockRailRect = (rail: HTMLElement) => {
  rail.getBoundingClientRect = () =>
    ({ left: 0, right: 16, top: 100, bottom: 200, width: 16, height: 100 }) as DOMRect;
  rail.setPointerCapture = vi.fn();
  rail.hasPointerCapture = vi.fn(() => true);
  rail.releasePointerCapture = vi.fn();
};

const selectionBlocked = () => document.documentElement.hasAttribute('data-drag-no-select');

const mockAnimationFrames = () => {
  const queue: FrameRequestCallback[] = [];
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => queue.push(callback));
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  return () => {
    while (queue.length > 0) queue.shift()!(0);
  };
};

function InViewHarness({ items }: { items: readonly TimelineMinimapItem[] }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [stripMap] = useState(() => new Map<string, HTMLSpanElement>());
  useTimelineMinimapInView(scrollRef, contentRef, items, stripMap, true);
  return (
    <>
      <div ref={scrollRef} data-testid="scroll-root">
        <div ref={contentRef}>
          {items.map((item) => (
            <div key={item.id} data-message-id={item.id} />
          ))}
        </div>
        <div data-held-end-spacer="" />
      </div>
      <TimelineMinimap items={items} stripMap={stripMap} onSelect={vi.fn()} />
    </>
  );
}

describe('TimelineMinimap', () => {
  it('mounts only the selected message, shows its formatted edit and never activates its links or disclosures', () => {
    const bodyEvent = message('$root', { body: 'Original route' });
    const next = message('$b', { body: 'Second turn\nBring https://example.org/checklist' });
    const show = (events: MatrixEvent[]) => (
      <TimelineMinimap
        items={deriveTimelineMinimapItems(events, EMPTY_ATTACHMENT_SEND_ROWS, () => false)}
        stripMap={new Map()}
        onSelect={vi.fn()}
      />
    );
    const { container, rerender } = render(show([bodyEvent, next]));
    const rail = screen.getByRole('slider');
    expect(screen.queryByText('Original route')).toBeNull();
    fireEvent.focus(rail);
    expect(rail.getAttribute('aria-valuetext')).toBe('Original route');

    const replacement = message('$edit', {
      body: '* Check the route.',
      'm.relates_to': { rel_type: 'm.replace', event_id: '$root' },
      'm.new_content': {
        msgtype: 'm.text',
        body: '> <@other:example.org> Quoted history\n\nPlain fallback, Closed notes, Hidden stop',
        format: 'org.matrix.custom.html',
        formatted_body:
          '<mx-reply>Quoted history</mx-reply><p>Check the <strong>route</strong>.</p>' +
          '<p>See <a href="https://example.org/route">the map</a> or https://example.org/backup.</p>' +
          '<pre><code>next_stop()</code></pre><img src="mxc://example.org/file" alt="map sketch">' +
          '<ul><li>[x] Checked the map</li><li>[ ] Confirm the route</li></ul>' +
          '<p>Permit<sup class="footnote-ref"><a id="fnref1" href="#fn1">[1]</a></sup></p>' +
          '<section class="footnotes"><ol class="footnotes-list"><li id="fn1" class="footnote-item">' +
          'The west gate closes at dusk.</li></ol></section>' +
          '<details><summary>Notes</summary>Closed notes</details><span data-mx-spoiler>Hidden stop</span>',
      },
    });
    bodyEvent.makeReplaced(replacement);
    // Thread bootstrap can load the replacement alongside the two actual messages.
    rerender(show([bodyEvent, replacement, next]));
    const preview = container.querySelector(previewBodySelector);
    expect(preview?.querySelector('strong')?.textContent).toBe('route');
    expect(preview?.querySelector('pre code')?.textContent).toBe('next_stop()');
    expect(preview?.textContent).toContain('the map');
    expect(preview?.textContent).toContain('map sketch');
    expect(Array.from(preview?.querySelectorAll('ul > li') ?? [], (li) => li.textContent)).toEqual([
      '[x] Checked the map',
      '[ ] Confirm the route',
    ]);
    expect(preview?.querySelector('sup')?.textContent).toBe('[1]');
    expect(preview?.querySelector('ol li')?.textContent).toBe('The west gate closes at dusk.');
    expect(preview?.querySelector('[id]')).toBeNull();
    expect(rail.getAttribute('aria-valuetext') ?? '').toContain('Check the route.');
    expect(preview?.textContent).not.toMatch(
      /Original route|Plain fallback|Quoted history|Closed notes|Hidden stop/
    );
    expect(rail.childElementCount).toBe(2); // Only the painted ticks are inside the button.
    expect(
      container.querySelector('a, details, img, input, [tabindex], [role="button"]')
    ).toBeNull();
    expect(container.querySelectorAll('button')).toHaveLength(1);

    fireEvent.keyDown(rail, { key: 'End' });
    expect(container.querySelector('strong, a')).toBeNull();
    expect(screen.getByText(/^Second turn/).textContent).toBe(
      'Second turn\nBring https://example.org/checklist'
    );
    expect(rail.getAttribute('aria-valuenow')).toBe('1');
    expect(rail.getAttribute('aria-valuetext')).toBe(
      'Second turn Bring https://example.org/checklist'
    );

    fireEvent.keyDown(rail, { key: 'ArrowUp' });
    expect(rail.getAttribute('aria-valuenow')).toBe('0');
    const value = rail.getAttribute('aria-valuetext') ?? '';
    expect(value).toContain('Check the route.');
    expect(value).toContain('the map');
    expect(value).toContain('next_stop()');
    expect(value).toContain('map sketch');
    expect(value).toContain('Notes');
    expect(value).toContain('[x] Checked the map');
    expect(value).toContain('[ ] Confirm the route');
    expect(value).toContain('Permit[1]');
    expect(value).toContain('The west gate closes at dusk.');
    expect(value).not.toMatch(
      /Original route|Plain fallback|Quoted history|Closed notes|Hidden stop/
    );

    fireEvent.blur(rail);
    expect(container.querySelector(previewBodySelector)).toBeNull();
    expect(rail.getAttribute('aria-valuetext') ?? '').not.toContain('Check the route.');
  });

  it('rechecks preview overflow when the same message remounts after the rail is hidden', () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(80);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(20);
    const items = [item('$fallback', ''), ITEMS[1]!];
    const show = (rows: typeof items) => (
      <TimelineMinimap items={rows} stripMap={new Map()} onSelect={vi.fn()} />
    );
    const { container, rerender } = render(show(items));
    const preview = () => container.querySelector(previewBodySelector);
    fireEvent.focus(screen.getByRole('slider'));
    expect(preview()?.hasAttribute('data-more-end')).toBe(true);
    rerender(show(items.slice(0, 1)));
    expect(preview()).toBeNull();
    rerender(show(items));
    expect(preview()?.hasAttribute('data-more-end')).toBe(true);
  });

  it('strips the Matrix reply quote from a plain media caption and the slider value', () => {
    const items = [
      item('$root', 'First turn'),
      {
        id: '$reply',
        bodyEvent: message('$reply', {
          msgtype: 'm.image',
          url: 'mxc://example.org/map',
          filename: 'harbor.png',
          body: '> <@other:example.org> Previously suggested route\n> via the north pier\n\nUse the south pier instead?',
          'm.relates_to': { 'm.in_reply_to': { event_id: '$root' } },
        }),
      },
    ];
    const { container } = render(
      <TimelineMinimap items={items} stripMap={new Map()} onSelect={vi.fn()} />
    );
    const rail = screen.getByRole('slider');
    fireEvent.focus(rail);
    fireEvent.keyDown(rail, { key: 'ArrowDown' });
    expect(container.querySelector(previewBodySelector)?.textContent).toBe(
      'Use the south pier instead?'
    );
    expect(rail.getAttribute('aria-valuetext')).toBe('Use the south pier instead?');
  });

  it('shows a static paste badge in a grouped composer caption, not the serialized marker', () => {
    const id = 'paste-a3f19c';
    const paste = { id, chars: 33727, fileName: getPasteFileName(id) };
    const raw = createPasteMarker(paste);
    const part = (index: number, role: SubmissionPart['role']): SubmissionPart => ({
      version: 2,
      id: 'paste-send',
      index,
      total: 2,
      more: index === 0,
      role,
    });
    const anchor = message(
      '$file',
      withPasteAttachmentMetadata(
        {
          msgtype: 'm.file',
          body: paste.fileName,
          url: 'mxc://example.org/paste',
          info: { mimetype: 'text/plain' },
          [SUBMISSION_CONTENT_KEY]: part(0, 'attachment'),
        },
        paste
      )
    );
    const caption = message('$caption', {
      body: `${raw}\n\nCan you check this route?`,
      format: 'org.matrix.custom.html',
      formatted_body: `<p>${formatPasteMarkerAsHtml({ ...paste, raw })}</p><p>Can you check this route?</p>`,
      [SUBMISSION_CONTENT_KEY]: part(1, 'caption'),
    });
    const rows = [anchor, caption, message('$b', { body: 'Next question' })];
    const room = new Room(anchor.getRoomId()!, mx, ME);
    const groups = attachmentSendRows({ room, rows });
    const items = deriveTimelineMinimapItems(rows, groups, () => false);
    expect(items[0]).toEqual({ id: '$file', bodyEvent: caption });
    const { container } = render(
      <TimelineMinimap items={items} stripMap={new Map()} onSelect={vi.fn()} />
    );
    const rail = screen.getByRole('slider');
    fireEvent.focus(rail);
    const preview = container.querySelector(previewBodySelector);
    expect(preview?.querySelector('[data-mindroom-paste-badge]')?.textContent).toBe(
      'Pasted text · 33.7K chars'
    );
    for (const text of [preview?.textContent ?? '', rail.getAttribute('aria-valuetext') ?? '']) {
      expect(text).toContain('Can you check this route?');
      expect(text).toContain('Pasted text');
      expect(text).not.toMatch(/mindroom-paste|paste-a3f19c/);
    }
    expect(container.querySelectorAll('button')).toHaveLength(1);
  });

  it.each(['warm', 'cold'] as const)(
    'shows a formatted long message without requesting hydration (%s cache)',
    async (cache) => {
      const bodyEvent = message(`$long-${cache}`, {
        msgtype: 'm.file',
        url: `mxc://example.org/long-${cache}`,
        filename: 'message-content.json',
        body: 'Can we try **the route**? ||Hidden waypoint||\n\n[Message continues in attached file]',
        'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
      });
      if (cache === 'warm') {
        await hydrateLongTextSource(
          getLongTextSource(bodyEvent.getContent())!,
          async () =>
            JSON.stringify({
              msgtype: 'm.text',
              body: 'Is the marked route usable? Hidden waypoint',
              format: 'org.matrix.custom.html',
              formatted_body:
                '<p>Is the <strong>marked route</strong> usable? <span data-mx-spoiler>Hidden waypoint</span></p>',
            }),
          mx
        );
      }
      const hydrate = vi.spyOn(attachmentRepository, 'hydrateCachedLongText');
      const items = [item('$root', 'First turn'), { id: bodyEvent.getId()!, bodyEvent }];
      const { container } = render(
        <TimelineMinimap items={items} stripMap={new Map()} onSelect={vi.fn()} />
      );
      const rail = screen.getByRole('slider');
      fireEvent.focus(rail);
      fireEvent.keyDown(rail, { key: 'ArrowDown' });
      const preview = container.querySelector(previewBodySelector);
      const question = cache === 'warm' ? 'Is the marked route usable?' : 'Can we try the route?';
      expect(preview?.querySelector('strong')?.textContent).toBe(
        cache === 'warm' ? 'marked route' : 'the route'
      );
      expect(preview?.textContent ?? '').toContain(question);
      expect(preview?.textContent ?? '').not.toContain('Hidden waypoint');
      expect(rail.getAttribute('aria-valuetext') ?? '').toContain(question);
      expect(rail.getAttribute('aria-valuetext') ?? '').not.toContain('Hidden waypoint');
      expect(hydrate).not.toHaveBeenCalled();
    }
  );

  it('jumps on a plain Space or Enter, never on a chord, which it still cancels, or a key another listener took', () => {
    const onSelect = vi.fn();
    const items = ['$a', '$b'].map((id) => item(id, id));
    render(<TimelineMinimap items={items} stripMap={new Map()} onSelect={onSelect} />);
    const rail = screen.getByRole('slider');
    fireEvent.focus(rail);
    // fireEvent is false when the event was cancelled: the button's click on release never comes.
    expect(
      fireEvent.keyDown(rail, { key: ' ', code: 'Space', ctrlKey: true, shiftKey: true })
    ).toBe(false);
    expect(fireEvent.keyDown(rail, { key: 'Enter', code: 'Enter', metaKey: true })).toBe(false);
    const taken = (event: KeyboardEvent) => event.preventDefault();
    window.addEventListener('keydown', taken, true);
    fireEvent.keyDown(rail, { key: ' ', code: 'Space' });
    window.removeEventListener('keydown', taken, true);
    expect(onSelect).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(rail, { key: ' ', code: 'Space' })).toBe(false);
    fireEvent.keyDown(rail, { key: 'Enter', code: 'Enter' });
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(onSelect).toHaveBeenCalledWith(items[0]);
  });

  it('scrubs across stripes during drag, keeps preview open off-rail, and suppresses the trailing click', () => {
    const onSelect = vi.fn();
    const onScrub = vi.fn();
    render(
      <TimelineMinimap items={ITEMS} stripMap={new Map()} onSelect={onSelect} onScrub={onScrub} />
    );
    const rail = screen.getByRole('slider');
    mockRailRect(rail);

    const p = { pointerId: 1, isPrimary: true, button: 0, buttons: 1 };
    expect(fireEvent.pointerDown(rail, { ...p, clientX: 8, clientY: 100 })).toBe(false);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(ITEMS[0]);
    expect(onScrub).not.toHaveBeenCalled();
    expect(selectionBlocked()).toBe(true);
    expect(screen.getByText('First turn')).toBeTruthy();

    // Moving horizontally off the rail and staying within the same stripe does not re-fire.
    fireEvent.pointerLeave(rail, { ...p, clientX: 120, clientY: 105 });
    fireEvent.mouseLeave(rail);
    fireEvent.pointerMove(rail, { ...p, clientX: 120, clientY: 110 });
    expect(onScrub).not.toHaveBeenCalled();
    expect(screen.getByText('First turn')).toBeTruthy();

    // Dragging across stripes fires onScrub once per newly entered item.
    fireEvent.pointerMove(rail, { ...p, clientX: 120, clientY: 150 });
    fireEvent.pointerMove(rail, { ...p, clientX: 120, clientY: 155 });
    fireEvent.pointerMove(rail, { ...p, clientX: 120, clientY: 200 });
    expect(onScrub.mock.calls).toEqual([[ITEMS[1]], [ITEMS[2]]]);
    expect(screen.getByText('Third turn')).toBeTruthy();

    // Releasing outside clears the preview, releases selection block, and ignores the trailing pointer click.
    fireEvent.pointerUp(rail, { ...p, clientX: 120, clientY: 200 });
    expect(selectionBlocked()).toBe(false);
    expect(screen.queryByText('Third turn')).toBeNull();
    fireEvent.click(rail, { detail: 1, clientX: 8, clientY: 200 });
    expect(onSelect).toHaveBeenCalledTimes(1);

    // A standalone programmatic/assistive click (detail === 0) selects.
    fireEvent.click(rail, { clientX: 8, clientY: 150 });
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(onSelect).toHaveBeenLastCalledWith(ITEMS[1]);
  });

  it('keeps hover preview open when releasing inside the rail and falls back to onSelect when onScrub is omitted', () => {
    const onSelect = vi.fn();
    render(<TimelineMinimap items={ITEMS} stripMap={new Map()} onSelect={onSelect} />);
    const rail = screen.getByRole('slider');
    mockRailRect(rail);

    const p = { pointerId: 2, isPrimary: true, button: 0, buttons: 1 };
    fireEvent.pointerDown(rail, { ...p, clientX: 8, clientY: 100 });
    fireEvent.pointerMove(rail, { ...p, clientX: 8, clientY: 150 });
    expect(onSelect.mock.calls).toEqual([[ITEMS[0]], [ITEMS[1]]]);

    vi.mocked(document.elementFromPoint).mockReturnValue(rail);
    fireEvent.pointerUp(rail, { ...p, clientX: 8, clientY: 150 });
    expect(selectionBlocked()).toBe(false);
    expect(screen.getByText('Second turn')).toBeTruthy();

    fireEvent.mouseLeave(rail);
    expect(screen.queryByText('Second turn')).toBeNull();
  });

  it.each(['pointerCancel', 'lostPointerCapture', 'unmount'] as const)(
    'cleans up active drag and selection block on %s',
    (end) => {
      const { unmount } = render(
        <TimelineMinimap items={ITEMS} stripMap={new Map()} onSelect={vi.fn()} />
      );
      const rail = screen.getByRole('slider');
      mockRailRect(rail);

      const p = { pointerId: 3, isPrimary: true, button: 0, buttons: 1 };
      fireEvent.pointerDown(rail, { ...p, clientX: 8, clientY: 100 });
      expect(selectionBlocked()).toBe(true);
      expect(screen.getByText('First turn')).toBeTruthy();

      if (end === 'unmount') {
        unmount();
      } else if (end === 'pointerCancel') {
        fireEvent.pointerCancel(rail, p);
      } else {
        fireEvent.lostPointerCapture(rail, p);
      }
      expect(selectionBlocked()).toBe(false);
      expect(screen.queryByText('First turn')).toBeNull();
    }
  );

  it('ignores non-primary presses and drags crossing the rail while allowing standalone clicks', () => {
    const onSelect = vi.fn();
    const onScrub = vi.fn();
    render(
      <TimelineMinimap items={ITEMS} stripMap={new Map()} onSelect={onSelect} onScrub={onScrub} />
    );
    const rail = screen.getByRole('slider');
    mockRailRect(rail);

    fireEvent.pointerDown(rail, { pointerId: 1, isPrimary: true, button: 2, clientY: 100 });
    fireEvent.pointerDown(rail, { pointerId: 2, isPrimary: false, button: 0, clientY: 100 });
    fireEvent.pointerMove(rail, { pointerId: 1, isPrimary: true, buttons: 1, clientY: 150 });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onScrub).not.toHaveBeenCalled();
    expect(selectionBlocked()).toBe(false);
    expect(screen.queryByText('Second turn')).toBeNull();

    // Plain hover with no button held shows the preview; standalone click selects without pointerdown.
    fireEvent.pointerMove(rail, { pointerId: 1, isPrimary: true, buttons: 0, clientY: 150 });
    expect(screen.getByText('Second turn')).toBeTruthy();
    fireEvent.click(rail, { clientX: 8, clientY: 200 });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(ITEMS[2]);
  });

  it('forwards vertical wheel events to scrollRef while ignoring horizontal and pinch-zoom gestures', () => {
    const scrollElement = document.createElement('div');
    Object.defineProperty(scrollElement, 'clientHeight', { value: 400, configurable: true });
    scrollElement.scrollTop = 100;
    const scrollRef = { current: scrollElement };
    const parentWheel = vi.fn();

    const { container, rerender } = render(
      <TimelineMinimap
        items={[ITEMS[0]!]}
        stripMap={new Map()}
        scrollRef={scrollRef}
        onSelect={vi.fn()}
      />
    );
    expect(screen.queryByRole('slider')).toBeNull();

    // Mounting after starting hidden must still attach the wheel listener.
    rerender(
      <TimelineMinimap
        items={ITEMS}
        stripMap={new Map()}
        scrollRef={scrollRef}
        onSelect={vi.fn()}
      />
    );
    container.addEventListener('wheel', parentWheel);
    const rail = screen.getByRole('slider');

    const pixelEvent = new WheelEvent('wheel', {
      deltaY: 120,
      deltaMode: WheelEvent.DOM_DELTA_PIXEL,
      cancelable: true,
      bubbles: true,
    });
    rail.dispatchEvent(pixelEvent);
    expect(pixelEvent.defaultPrevented).toBe(true);
    expect(scrollElement.scrollTop).toBe(220);

    const lineEvent = new WheelEvent('wheel', {
      deltaY: 3,
      deltaMode: WheelEvent.DOM_DELTA_LINE,
      cancelable: true,
      bubbles: true,
    });
    rail.dispatchEvent(lineEvent);
    expect(lineEvent.defaultPrevented).toBe(true);
    expect(scrollElement.scrollTop).toBe(268);

    const pageEvent = new WheelEvent('wheel', {
      deltaY: -0.5,
      deltaMode: WheelEvent.DOM_DELTA_PAGE,
      cancelable: true,
      bubbles: true,
    });
    rail.dispatchEvent(pageEvent);
    expect(pageEvent.defaultPrevented).toBe(true);
    expect(scrollElement.scrollTop).toBe(68);
    expect(parentWheel).toHaveBeenCalledTimes(3);

    const horizontalEvent = new WheelEvent('wheel', {
      deltaX: 50,
      deltaY: 10,
      deltaMode: WheelEvent.DOM_DELTA_PIXEL,
      cancelable: true,
      bubbles: true,
    });
    rail.dispatchEvent(horizontalEvent);
    expect(horizontalEvent.defaultPrevented).toBe(false);
    expect(scrollElement.scrollTop).toBe(68);

    const ctrlPinchEvent = new WheelEvent('wheel', {
      ctrlKey: true,
      deltaY: 40,
      deltaMode: WheelEvent.DOM_DELTA_PIXEL,
      cancelable: true,
      bubbles: true,
    });
    rail.dispatchEvent(ctrlPinchEvent);
    expect(ctrlPinchEvent.defaultPrevented).toBe(false);
    expect(scrollElement.scrollTop).toBe(68);

    const metaPinchEvent = new WheelEvent('wheel', {
      metaKey: true,
      deltaY: 40,
      deltaMode: WheelEvent.DOM_DELTA_PIXEL,
      cancelable: true,
      bubbles: true,
    });
    rail.dispatchEvent(metaPinchEvent);
    expect(metaPinchEvent.defaultPrevented).toBe(false);
    expect(scrollElement.scrollTop).toBe(68);

    const zeroEvent = new WheelEvent('wheel', {
      deltaY: 0,
      deltaMode: WheelEvent.DOM_DELTA_PIXEL,
      cancelable: true,
      bubbles: true,
    });
    rail.dispatchEvent(zeroEvent);
    expect(zeroEvent.defaultPrevented).toBe(false);
    expect(scrollElement.scrollTop).toBe(68);
  });

  it('selects once without entering a stuck drag when setPointerCapture throws', () => {
    const onSelect = vi.fn();
    const onScrub = vi.fn();
    render(
      <TimelineMinimap items={ITEMS} stripMap={new Map()} onSelect={onSelect} onScrub={onScrub} />
    );
    const rail = screen.getByRole('slider');
    mockRailRect(rail);
    rail.setPointerCapture = vi.fn(() => {
      throw new DOMException('No active pointer', 'NotFoundError');
    });

    const p = { pointerId: 99, isPrimary: true, button: 0, buttons: 1 };
    fireEvent.pointerDown(rail, { ...p, clientX: 8, clientY: 100 });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(ITEMS[0]);
    expect(selectionBlocked()).toBe(false);

    // Subsequent pointermove does not scrub because drag was never entered.
    fireEvent.pointerMove(rail, { ...p, clientX: 8, clientY: 200 });
    expect(onScrub).not.toHaveBeenCalled();
    expect(onSelect).toHaveBeenCalledTimes(1);

    // Hover state can still clear normally on pointer leave.
    fireEvent.pointerLeave(rail, p);
    expect(screen.queryByText('First turn')).toBeNull();
  });

  it('continues into drag normally when setPointerCapture is undefined', () => {
    const onSelect = vi.fn();
    const onScrub = vi.fn();
    render(
      <TimelineMinimap items={ITEMS} stripMap={new Map()} onSelect={onSelect} onScrub={onScrub} />
    );
    const rail = screen.getByRole('slider');
    rail.getBoundingClientRect = () =>
      ({ left: 0, right: 16, top: 100, bottom: 200, width: 16, height: 100 }) as DOMRect;
    Object.defineProperty(rail, 'setPointerCapture', { value: undefined, configurable: true });

    const p = { pointerId: 7, isPrimary: true, button: 0, buttons: 1 };
    fireEvent.pointerDown(rail, { ...p, clientX: 8, clientY: 100 });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(selectionBlocked()).toBe(true);

    fireEvent.pointerMove(rail, { ...p, clientX: 8, clientY: 200 });
    expect(onScrub).toHaveBeenCalledWith(ITEMS[2]);

    fireEvent.pointerUp(rail, { ...p, clientX: 8, clientY: 200 });
    expect(selectionBlocked()).toBe(false);
  });

  it('toggles data-expanded on hover, drag, focus, blur, and pointer leave', () => {
    render(<TimelineMinimap items={ITEMS} stripMap={new Map()} onSelect={vi.fn()} />);
    const rail = screen.getByRole('slider');
    mockRailRect(rail);

    expect(rail.getAttribute('data-expanded')).toBe('false');

    fireEvent.pointerMove(rail, { pointerId: 1, isPrimary: true, buttons: 0, clientY: 150 });
    expect(rail.getAttribute('data-expanded')).toBe('true');
    fireEvent.pointerLeave(rail, { pointerId: 1 });
    expect(rail.getAttribute('data-expanded')).toBe('false');

    fireEvent.focus(rail);
    expect(rail.getAttribute('data-expanded')).toBe('true');
    fireEvent.blur(rail);
    expect(rail.getAttribute('data-expanded')).toBe('false');

    const p = { pointerId: 2, isPrimary: true, button: 0, buttons: 1 };
    fireEvent.pointerDown(rail, { ...p, clientX: 8, clientY: 100 });
    expect(rail.getAttribute('data-expanded')).toBe('true');
    fireEvent.pointerUp(rail, { ...p, clientX: 120, clientY: 100 });
    expect(rail.getAttribute('data-expanded')).toBe('false');
  });

  it('caps rendered stripes at 44, shows position counter only when bucketed, and scrubs exact items', () => {
    const onSelect = vi.fn();
    const onScrub = vi.fn();
    const stripMap = new Map<string, HTMLSpanElement>();
    const exactCapItems = makeItems(TIMELINE_MINIMAP_MAX_SLOTS);
    const { container, rerender } = render(
      <TimelineMinimap
        items={exactCapItems}
        stripMap={stripMap}
        onSelect={onSelect}
        onScrub={onScrub}
      />
    );
    const rail = screen.getByRole('slider');
    mockRailRect(rail);

    expect(container.querySelectorAll('[data-minimap-strip]')).toHaveLength(
      TIMELINE_MINIMAP_MAX_SLOTS
    );
    fireEvent.focus(rail);
    expect(screen.getByText('Turn 1')).toBeTruthy();
    expect(screen.queryByText(`1 / ${TIMELINE_MINIMAP_MAX_SLOTS}`)).toBeNull();
    fireEvent.blur(rail);

    const largeItems = makeItems(200);
    rerender(
      <TimelineMinimap
        items={largeItems}
        stripMap={stripMap}
        onSelect={onSelect}
        onScrub={onScrub}
      />
    );
    expect(container.querySelectorAll('[data-minimap-strip]')).toHaveLength(
      TIMELINE_MINIMAP_MAX_SLOTS
    );
    expect(stripMap.size).toBe(TIMELINE_MINIMAP_MAX_SLOTS);
    expect(rail.getAttribute('aria-valuemax')).toBe('199');
    expect(rail.style.height).toContain('344px');

    const p = { pointerId: 4, isPrimary: true, button: 0, buttons: 1 };
    fireEvent.pointerDown(rail, { ...p, clientX: 8, clientY: 100 });
    expect(onSelect).toHaveBeenCalledWith(largeItems[0]);
    expect(screen.getByText('1 / 200')).toBeTruthy();

    fireEvent.pointerMove(rail, { ...p, clientX: 8, clientY: 150 });
    expect(onScrub).toHaveBeenLastCalledWith(largeItems[100]);
    expect(screen.getByText('101 / 200')).toBeTruthy();
    expect(screen.getByText('Turn 101')).toBeTruthy();

    fireEvent.pointerMove(rail, { ...p, clientX: 8, clientY: 200 });
    expect(onScrub).toHaveBeenLastCalledWith(largeItems[199]);
    expect(screen.getByText('200 / 200')).toBeTruthy();
    expect(screen.getByText('Turn 200')).toBeTruthy();

    fireEvent.pointerUp(rail, { ...p, clientX: 120, clientY: 200 });
    expect(screen.queryByText('200 / 200')).toBeNull();

    fireEvent.focus(rail);
    fireEvent.keyDown(rail, { key: 'ArrowDown' });
    expect(screen.getByText('2 / 200')).toBeTruthy();
    fireEvent.keyDown(rail, { key: 'End' });
    expect(screen.getByText('200 / 200')).toBeTruthy();
  });

  it('lights up the bucketed slot when a member item is in view and clears it when scrolled away', () => {
    const flushRaf = mockAnimationFrames();
    const items = makeItems(200);
    let scrollOffset = 10000;

    const { container } = render(<InViewHarness items={items} />);
    const scrollRoot = screen.getByTestId('scroll-root');
    scrollRoot.getBoundingClientRect = () =>
      ({ top: 0, bottom: 100, left: 0, right: 400, width: 400, height: 100 }) as DOMRect;
    scrollRoot.querySelectorAll<HTMLElement>('[data-message-id]').forEach((node, index) => {
      node.getBoundingClientRect = () =>
        ({
          top: index * 100 - scrollOffset,
          bottom: (index + 1) * 100 - scrollOffset,
          left: 0,
          right: 400,
          width: 400,
          height: 100,
        }) as DOMRect;
    });

    const strips = Array.from(container.querySelectorAll<HTMLSpanElement>('[data-minimap-strip]'));
    const midSlot = resolveTimelineMinimapSlotIndex(100, items.length, TIMELINE_MINIMAP_MAX_SLOTS);
    const lastSlot = TIMELINE_MINIMAP_MAX_SLOTS - 1;

    flushRaf();
    expect(strips[midSlot]?.dataset.inView).toBe('true');
    expect(strips[0]?.dataset.inView).toBe('false');
    expect(strips[lastSlot]?.dataset.inView).toBe('false');

    scrollOffset = 19900;
    fireEvent.scroll(scrollRoot);
    flushRaf();
    expect(strips[midSlot]?.dataset.inView).toBe('false');
    expect(strips[lastSlot]?.dataset.inView).toBe('true');
  });

  it('refreshes stripe visibility as a leading spacer is inserted, resized, replaced, or removed', async () => {
    const flushRaf = mockAnimationFrames();
    const observed = new Set<Element>();
    let resizeObserved: ((target: Element) => void) | undefined;
    class TestResizeObserver implements ResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeObserved = (target) => {
          if (observed.has(target)) callback([], this);
        };
      }

      observe(target: Element) {
        observed.add(target);
      }

      unobserve(target: Element) {
        observed.delete(target);
      }

      disconnect() {
        observed.clear();
      }
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver);

    const { container } = render(<InViewHarness items={ITEMS} />);
    const scrollRoot = screen.getByTestId('scroll-root');
    const content = scrollRoot.firstElementChild!;
    const stripe = container.querySelector('[data-minimap-strip]')!;
    scrollRoot.getBoundingClientRect = () => new DOMRect(0, 0, 400, 100);
    Array.from(content.children).forEach((row, index) => {
      row.getBoundingClientRect = () => {
        const leading = content.previousElementSibling;
        const inset = leading instanceof HTMLElement ? Number.parseFloat(leading.style.height) : 0;
        return new DOMRect(0, inset + index * 100, 400, 100);
      };
    });
    flushRaf();
    expect(stripe.getAttribute('data-in-view')).toBe('true');

    const spacer = document.createElement('div');
    spacer.style.height = '120px';
    content.before(spacer);
    await Promise.resolve(); // Deliver the child-list mutation before the next frame.
    flushRaf();
    expect(stripe.getAttribute('data-in-view')).toBe('false');
    expect(observed).toEqual(new Set([scrollRoot, spacer, content]));

    spacer.style.height = '40px';
    resizeObserved?.(spacer);
    flushRaf();
    expect(stripe.getAttribute('data-in-view')).toBe('true');

    const header = document.createElement('div');
    header.style.height = '120px';
    spacer.replaceWith(header);
    await Promise.resolve();
    flushRaf();
    expect(stripe.getAttribute('data-in-view')).toBe('false');
    expect(observed).toEqual(new Set([scrollRoot, header, content]));

    header.remove();
    await Promise.resolve();
    flushRaf();
    expect(stripe.getAttribute('data-in-view')).toBe('true');
    expect(observed).toEqual(new Set([scrollRoot, content]));
  });

  it('defers ResizeObserver registration to rAF and keeps the observer across item updates', () => {
    const flushRaf = mockAnimationFrames();
    let constructions = 0;
    let observeCalls = 0;
    const observed = new Set<Element>();
    class TestResizeObserver implements ResizeObserver {
      constructor(_callback: ResizeObserverCallback) {
        constructions += 1;
      }

      observe(target: Element) {
        observeCalls += 1;
        observed.add(target);
      }

      unobserve(target: Element) {
        observed.delete(target);
      }

      disconnect() {
        observed.clear();
      }
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver);

    const { rerender } = render(<InViewHarness items={makeItems(3)} />);
    const scrollRoot = screen.getByTestId('scroll-root');
    const content = scrollRoot.firstElementChild!;

    // No synchronous observe() during useEffect (avoids RO loop errors when flushSync runs mid-RO).
    expect(observeCalls).toBe(0);

    flushRaf();
    expect(constructions).toBe(1);
    expect(observed).toEqual(new Set([scrollRoot, content]));
    const initialObserveCalls = observeCalls;

    // Appending/prepending items updates stripe slots without recreating or re-observing.
    rerender(<InViewHarness items={makeItems(6)} />);
    flushRaf();
    expect(constructions).toBe(1);
    expect(observeCalls).toBe(initialObserveCalls);
  });

  it('activates the exact stripe under the pointer for every stripe center at 45 turns', () => {
    const items = makeItems(TIMELINE_MINIMAP_MAX_SLOTS + 1);
    const { container } = render(
      <TimelineMinimap items={items} stripMap={new Map()} onSelect={vi.fn()} />
    );
    const rail = screen.getByRole('slider');
    mockRailRect(rail);
    const strips = Array.from(container.querySelectorAll<HTMLSpanElement>('[data-minimap-strip]'));

    for (let slotIndex = 0; slotIndex < TIMELINE_MINIMAP_MAX_SLOTS; slotIndex += 1) {
      const topPercent = resolveTimelineMinimapTopPercent(slotIndex, TIMELINE_MINIMAP_MAX_SLOTS);
      fireEvent.pointerMove(rail, {
        pointerId: 1,
        isPrimary: true,
        buttons: 0,
        clientY: 100 + topPercent,
      });
      const activeSlots = strips.flatMap((strip, index) =>
        strip.className === css.MinimapStrip.Active ? [index] : []
      );
      expect(activeSlots).toEqual([slotIndex]);
    }
  });
});
