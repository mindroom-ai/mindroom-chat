import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { LinkFaviconContext, MessageLink } from './MessageLink';

describe('MessageLink icon eligibility', () => {
  it.each([
    'mailto:alice@example.com',
    'ftp://example.com/file',
    '#section',
    '/relative',
    'https://localhost/path',
    'http://192.168.1.2/path',
    'http://2130706433/path',
    'https://[::1]/path',
    'https://printer.lan/path',
    'https://work.internal/path',
    'https://name.local/path',
    'https://hidden.onion/path',
    'https://host.test/path',
    'https://user:password@example.com/path',
    'https://example.com:8443/path',
    'https://matrix.to/#/!room:example.com',
    'https://www.matrix.to/#/!room:example.com',
    'https://chat.mindroom.chat/settings',
    'invalid',
  ])('does not pass non-web, private or internal destinations to the renderer: %s', (href) => {
    const render = vi.fn(() => null);
    const markup = renderToStaticMarkup(
      <LinkFaviconContext value={render}>
        <MessageLink href={href} showFavicon>
          Link
        </MessageLink>
      </LinkFaviconContext>
    );
    expect(render).not.toHaveBeenCalled();
    expect(markup).toBe(`<a href="${href}">Link</a>`);
  });

  it('passes a canonical icon URL without altering the link', () => {
    const render = vi.fn(() => null);
    const href = 'http://GitHub.COM./one?q=value#part';
    const markup = renderToStaticMarkup(
      <LinkFaviconContext value={render}>
        <MessageLink href={href} showFavicon target="_blank" rel="noreferrer noopener">
          Docs
        </MessageLink>
      </LinkFaviconContext>
    );
    expect(render).toHaveBeenCalledExactlyOnceWith(href, 'https://github.com/favicon.ico');
    expect(markup).toBe(`<a href="${href}" target="_blank" rel="noreferrer noopener">Docs</a>`);
  });
});
