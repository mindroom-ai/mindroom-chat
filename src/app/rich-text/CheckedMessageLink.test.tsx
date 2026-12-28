// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CheckedMessageLink } from './CheckedMessageLink';
import {
  MessageDestinationSourceContext,
  OpenDestinationLinkContext,
} from './messageDestinationLinks';
import { MessageLinkCardContext } from './messageLinkCards';

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn }) };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const renderLink = (
  show: ((link: HTMLAnchorElement, href: string) => boolean) | undefined,
  text = 'A link',
  href = 'https://good.example/pull/1',
  onParentClick?: () => void
) => {
  const parent = (
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
    <div onClick={onParentClick}>
      <CheckedMessageLink href={href}>{text}</CheckedMessageLink>
    </div>
  );
  render(<MessageLinkCardContext value={show}>{parent}</MessageLinkCardContext>);
  return screen.getByRole('link');
};

describe('CheckedMessageLink with a link card', () => {
  it('shows the card on a plain click and does not follow the link', () => {
    const show = vi.fn(() => true);
    const link = renderLink(show);
    expect(fireEvent.click(link)).toBe(false);
    expect(show).toHaveBeenCalledWith(link, 'https://good.example/pull/1');
  });

  it.each(['ctrlKey', 'metaKey', 'shiftKey', 'altKey'])('follows the link with %s', (modifier) => {
    const show = vi.fn(() => true);
    const link = renderLink(show);
    expect(fireEvent.click(link, { [modifier]: true })).toBe(true);
    expect(show).not.toHaveBeenCalled();
  });

  it('follows the link when no card takes it', () => {
    const show = vi.fn(() => false);
    const link = renderLink(show);
    expect(fireEvent.click(link)).toBe(true);
    expect(show).toHaveBeenCalledOnce();
  });

  it('asks first for a misleading link, focuses the dialog and opens without a card on confirmation', async () => {
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([
      new DOMRect(),
    ] as unknown as DOMRectList);
    const show = vi.fn(() => true);
    const link = renderLink(show, 'https://good.example', 'https://evil.example/');
    expect(fireEvent.click(link)).toBe(false);
    const prompt = screen.getByRole('dialog');
    const dialog = within(prompt);
    const cancel = dialog.getByRole('button', { name: 'Cancel' });
    const open = dialog.getByRole('button', { name: 'Open link' });
    expect(dialog.getAllByRole('button')).toEqual([open, cancel]);
    await waitFor(() => expect(document.activeElement).toBe(prompt));
    expect(show).not.toHaveBeenCalled();
    const clicks: boolean[] = [];
    link.addEventListener('click', (evt) => clicks.push(evt.defaultPrevented));
    fireEvent.click(open);
    expect(clicks).toEqual([false]);
    expect(show).not.toHaveBeenCalled();
  });

  it('allows Escape to dismiss the link prompt without opening the link', async () => {
    const link = renderLink(undefined, 'https://good.example', 'https://evil.example/');
    expect(fireEvent.click(link)).toBe(false);
    const prompt = screen.getByRole('dialog');
    await waitFor(() => expect(document.activeElement).toBe(prompt));
    fireEvent.keyDown(prompt, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('changes nothing without a provider', () => {
    const link = renderLink(undefined);
    expect(fireEvent.click(link)).toBe(true);
  });

  it('stops the click from reaching the thread card', () => {
    const parent = vi.fn();
    const link = renderLink(() => true, 'A link', 'https://good.example/pull/1', parent);
    fireEvent.click(link);
    expect(parent).not.toHaveBeenCalled();
  });

  it('marks the Open button for desktop preload and avoids a scripted anchor click in Electron', () => {
    // Only the bridge's presence matters here.
    Object.defineProperty(window, 'mindroomDesktop', { configurable: true, value: {} });
    try {
      const link = renderLink(undefined, 'https://good.example', 'https://evil.example/');
      expect(fireEvent.click(link)).toBe(false);
      const openButton = screen.getByRole('button', { name: 'Open link' });
      expect(openButton.getAttribute('data-open-external')).toBe('https://evil.example/');
      const anchorClicks = vi.fn();
      link.addEventListener('click', anchorClicks);
      fireEvent.click(openButton);
      expect(anchorClicks).not.toHaveBeenCalled();
      expect(screen.queryByRole('dialog')).toBeNull();
    } finally {
      Reflect.deleteProperty(window, 'mindroomDesktop');
    }
  });
});

it('confirms a different visible destination under the same hash router basename', () => {
  const open = vi.fn();
  const baseUrl = 'https://chat.example.org/deploy/#/chat';
  const href = `${baseUrl}/ui/settings/appearance`;
  render(
    <OpenDestinationLinkContext value={{ open, addressing: { baseUrl } }}>
      <CheckedMessageLink href={href}>{`${baseUrl}/ui/settings/notifications`}</CheckedMessageLink>
    </OpenDestinationLinkContext>
  );
  expect(fireEvent.click(screen.getByRole('link'))).toBe(false);
  expect(open).not.toHaveBeenCalled();
  const dialog = within(screen.getByRole('dialog'));
  expect(dialog.getByText(href)).toBeTruthy();
  fireEvent.click(dialog.getByRole('button', { name: 'Open link' }));
  expect(open).toHaveBeenCalledExactlyOnceWith(href, undefined);
});

it('only activates a destination after a primary click and preserves its source', () => {
  const open = vi.fn(() => true);
  const href = 'mindroom://ui/room/panel/members';
  const source = { roomId: '!room:example.test', threadId: '$root' };
  render(
    <OpenDestinationLinkContext value={{ open }}>
      <MessageDestinationSourceContext value={source}>
        <CheckedMessageLink href={href} target="_blank">
          Members
        </CheckedMessageLink>
        <CheckedMessageLink href={href} passive>
          Passive
        </CheckedMessageLink>
      </MessageDestinationSourceContext>
    </OpenDestinationLinkContext>
  );
  const link = screen.getByRole('link', { name: 'Members' });
  expect(link.getAttribute('target')).toBeNull();
  expect(fireEvent.click(link, { metaKey: true })).toBe(false);
  expect(fireEvent.click(screen.getByRole('link', { name: 'Passive' }))).toBe(false);
  expect(open).not.toHaveBeenCalled();
  expect(fireEvent.click(link)).toBe(false);
  expect(open).toHaveBeenCalledExactlyOnceWith(href, source);
});
