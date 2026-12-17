import { useMemo } from 'react';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { MAX_TEXT_HIGHLIGHT_LENGTH } from '../../rich-text/code/codeHighlightLimits';
import { renderLive } from '../../rich-text/markdown/markdownCore';
import { FootnoteScopeProvider } from '../../rich-text/Footnote';
import { MessageLinkCardContext, MessageLinkHostContext } from '../../rich-text/messageLinkCards';
import { parseHtml } from '../../rich-text/parseHtml';
import {
  isFootnoteHref,
  sanitizeCustomHtml,
  type SanitizeCustomHtmlOptions,
} from '../../rich-text/sanitize';
import { useBodySanitizeOptions } from '../content/useBodySanitizeOptions';
import { getReactCustomHtmlParser, LINKIFY_OPTS } from '../html/react-custom-html-parser';
import { TextAttachmentViewer, type TextAttachmentSourceProps } from './TextAttachmentViewer';
import * as css from './MarkdownViewer.css';

const isAllowedViewerHref = (href: string): boolean => {
  if (isFootnoteHref(href)) return true;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(href)?.[1];
  if (!scheme) return false;
  return !/^(?:https?|ftp)$/i.test(scheme) || /^[^:]+:\/\/[^/?#\s]/.test(href);
};

const MARKDOWN_VIEWER_SANITIZE_POLICY: SanitizeCustomHtmlOptions['policy'] = {
  transformTags: {
    a: (tagName, attribs) => {
      const href = attribs.href?.trim();
      if (href && isAllowedViewerHref(href)) {
        return { tagName, attribs };
      }
      return { tagName: 'a', attribs: {} };
    },
    img: (_tagName, attribs) => ({
      tagName: 'span',
      attribs: {},
      text: attribs.alt ?? '',
    }),
  },
};

export function MarkdownPage({ text, compact = false }: { text: string; compact?: boolean }) {
  const client = useMatrixClient();
  const sanitizeOptions = useBodySanitizeOptions();
  const content = useMemo(() => {
    const html = renderLive(text, true);
    const sanitized = sanitizeCustomHtml(html, {
      ...sanitizeOptions,
      policy: MARKDOWN_VIEWER_SANITIZE_POLICY,
    });
    const parserOptions = getReactCustomHtmlParser(client, undefined, {
      linkifyOpts: LINKIFY_OPTS,
      httpsImages: false,
      mxcImages: false,
      matrixMentions: false,
      showLinkFavicons: false,
      noninteractive: compact,
    });
    return parseHtml(sanitized, parserOptions);
  }, [client, compact, sanitizeOptions, text]);

  return (
    <div className={compact ? css.CompactMarkdownPage : css.MarkdownPage} dir="auto">
      {/* The viewer portal still inherits room context. Keep attachment links out of room cards. */}
      <MessageLinkCardContext value={undefined}>
        <MessageLinkHostContext value={undefined}>
          <FootnoteScopeProvider isolate>{content}</FootnoteScopeProvider>
        </MessageLinkHostContext>
      </MessageLinkCardContext>
    </div>
  );
}

export function MarkdownViewer(props: TextAttachmentSourceProps) {
  return (
    <TextAttachmentViewer
      {...props}
      langName="markdown"
      tooLargeToRender={props.text.length > MAX_TEXT_HIGHLIGHT_LENGTH}
      renderedBody={<MarkdownPage text={props.text} />}
      renderedContentClassName={css.RenderedCanvas}
    />
  );
}
