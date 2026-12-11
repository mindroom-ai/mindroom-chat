import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { isTag } from 'domhandler';
import { Icon, Icons, Text } from 'folds';
import { domToReact, type DOMNode, type HTMLReactParserOptions } from 'html-react-parser';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { MAX_TEXT_HIGHLIGHT_LENGTH } from '../../rich-text/code/codeHighlightLimits';
import { FootnoteScopeProvider } from '../../rich-text/Footnote';
import { MessageLinkCardContext, MessageLinkHostContext } from '../../rich-text/messageLinkCards';
import { parseHtml } from '../../rich-text/parseHtml';
import {
  isFootnoteHref,
  sanitizeCustomHtml,
  type SanitizeCustomHtmlOptions,
} from '../../rich-text/sanitize';
import { Chip } from '../../ui/glass/GlassPrimitives';
import { useAttachmentSave } from '../content/attachmentDownload';
import { useBodySanitizeOptions } from '../content/useBodySanitizeOptions';
import { getReactCustomHtmlParser, LINKIFY_OPTS } from '../html/react-custom-html-parser';
import { renderLiveMarkdown } from '../live/liveMarkdown';
import { TextViewer } from './TextViewer';
import * as css from './MarkdownViewer.css';

const MODES = ['rendered', 'raw'] as const;
type Mode = (typeof MODES)[number];

const MARKDOWN_VIEWER_SANITIZE_POLICY: SanitizeCustomHtmlOptions['policy'] = {
  transformTags: {
    a: (tagName, attribs) => {
      const href = attribs.href?.trim();
      if (href && (isFootnoteHref(href) || /^[a-z][a-z0-9+.-]*:/i.test(href))) {
        return { tagName, attribs };
      }
      return { tagName: 'a', attribs: {} };
    },
    img: (_tagName, attribs) => ({
      tagName: 'span',
      // The shared sanitizer's source-less image filter still sees the original tag name.
      // Give it a placeholder that sanitize-html does not enumerate or output.
      attribs: Object.defineProperty({}, 'src', { value: 'blocked' }),
      text: attribs.alt ?? '',
    }),
  },
};

type MarkdownViewerProps = {
  name: string;
  text: string;
  source: Parameters<typeof useAttachmentSave>[0];
  requestClose: () => void;
};

export function MarkdownViewer({ name, text, source, requestClose }: MarkdownViewerProps) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const [downloadStatus, download] = useAttachmentSave(source, name);
  const pending = downloadStatus === 'loading';
  const failed = downloadStatus === 'error';
  const idBase = useId();
  const panelId = `${idBase}-panel`;
  const tabId = (tab: Mode) => `${idBase}-tab-${tab}`;
  const sanitizeOptions = useBodySanitizeOptions();
  const tooLargeToRender = text.length > MAX_TEXT_HIGHLIGHT_LENGTH;
  const [mode, setMode] = useState<Mode>(tooLargeToRender ? 'raw' : 'rendered');
  const activeMode = tooLargeToRender ? 'raw' : mode;
  const tabs = useRef<Partial<Record<Mode, HTMLButtonElement | null>>>({});

  const renderedPage = useMemo(() => {
    if (activeMode !== 'rendered') return undefined;
    const html = renderLiveMarkdown(text, { commonMarkHtml: true }) ?? '';
    const sanitized = sanitizeCustomHtml(html, {
      ...sanitizeOptions,
      policy: MARKDOWN_VIEWER_SANITIZE_POLICY,
    });
    const baseParser = getReactCustomHtmlParser(client, undefined, {
      linkifyOpts: LINKIFY_OPTS,
      httpsImages: false,
      mxcImages: false,
      showLinkFavicons: false,
    });
    const baseReplace = baseParser.replace;
    const parserOptions: HTMLReactParserOptions & {
      childrenOptions: HTMLReactParserOptions;
    } = {
      ...baseParser,
      get childrenOptions(): HTMLReactParserOptions {
        return parserOptions;
      },
      replace: (domNode: DOMNode, index: number) => {
        if (isTag(domNode) && domNode.name === 'a' && !domNode.attribs.href) {
          // Keep the DOM ancestor for Linkify's check, but never render an anchor.
          return <span>{domToReact(domNode.children as DOMNode[], parserOptions)}</span>;
        }
        return baseReplace?.call(parserOptions, domNode, index);
      },
    };
    const content = parseHtml(sanitized, parserOptions);
    return (
      <div className={css.MarkdownPage} dir="auto">
        {/* The viewer portal still inherits room context. Keep attachment links out of room cards. */}
        <MessageLinkCardContext value={undefined}>
          <MessageLinkHostContext value={undefined}>
            <FootnoteScopeProvider isolate>{content}</FootnoteScopeProvider>
          </MessageLinkHostContext>
        </MessageLinkCardContext>
      </div>
    );
  }, [activeMode, client, sanitizeOptions, text]);

  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, tab: Mode) => {
    let next: Mode;
    switch (event.key) {
      case 'Home':
        next = 'rendered';
        break;
      case 'End':
        next = 'raw';
        break;
      case 'ArrowLeft':
      case 'ArrowRight':
        // With two tabs, moving in either direction selects the other one.
        next = tab === 'rendered' ? 'raw' : 'rendered';
        break;
      default:
        return;
    }
    event.preventDefault();
    if (tooLargeToRender) next = 'raw';
    setMode(next);
    tabs.current[next]?.focus();
  };

  const toolbar = (
    <div className={css.Toolbar}>
      <div className={css.StripBar}>
        <div role="tablist" className={css.Tabs} aria-label={t('sharedUi.markdownViewer.viewMode')}>
          {MODES.map((tab) => (
            <button
              key={tab}
              ref={(button) => {
                tabs.current[tab] = button;
              }}
              type="button"
              role="tab"
              id={tabId(tab)}
              className={css.Tab}
              aria-controls={panelId}
              aria-selected={activeMode === tab}
              tabIndex={activeMode === tab ? 0 : -1}
              disabled={tooLargeToRender && tab === 'rendered'}
              onClick={() => setMode(tab)}
              onKeyDown={(event) => onTabKeyDown(event, tab)}
            >
              {t(
                tab === 'rendered'
                  ? 'sharedUi.markdownViewer.rendered'
                  : 'sharedUi.markdownViewer.raw'
              )}
            </button>
          ))}
        </div>
        <Chip
          before={<Icon src={failed ? Icons.Warning : Icons.Download} size="50" />}
          aria-busy={pending}
          disabled={pending}
          onClick={() => {
            download().catch(() => undefined);
          }}
          radii="300"
          variant={failed ? 'Critical' : 'Primary'}
        >
          <Text size="B300">
            {t(
              failed ? 'sharedUi.markdownViewer.retryDownload' : 'sharedUi.markdownViewer.download'
            )}
          </Text>
        </Chip>
      </div>
      {tooLargeToRender && (
        <Text as="p" size="T300" className={css.LargeFileBanner}>
          {t('sharedUi.markdownViewer.tooLargeToRender')}
        </Text>
      )}
    </div>
  );

  return (
    <TextViewer
      name={name}
      text={text}
      langName="markdown"
      requestClose={requestClose}
      subheader={toolbar}
      contentProps={{
        id: panelId,
        role: 'tabpanel',
        'aria-labelledby': tabId(activeMode),
        tabIndex: 0,
      }}
      contentClassName={activeMode === 'rendered' ? css.RenderedCanvas : undefined}
      viewportClassName={css.Panel}
      body={renderedPage}
    />
  );
}
