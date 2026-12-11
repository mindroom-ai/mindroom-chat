import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, Icons, Text } from 'folds';
import type { MatrixClient } from 'matrix-js-sdk';
import { useAlive } from '../../lib/hooks/useAlive';
import { saveFile } from '../../native/nativeFileSave';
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
import { DOWNLOAD_MIME_TYPE } from '../content/attachmentDownload';
import { MAX_FILE_PREVIEW_BYTES } from '../content/fileTextPreview';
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
      return { tagName: 'span', attribs: {} };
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
  blob?: Blob;
  client: MatrixClient;
  requestClose: () => void;
};

export function MarkdownViewer({ name, text, blob, client, requestClose }: MarkdownViewerProps) {
  const { t } = useTranslation();
  const idBase = useId();
  const panelId = `${idBase}-panel`;
  const tabId = (tab: Mode) => `${idBase}-tab-${tab}`;
  const sanitizeOptions = useBodySanitizeOptions();
  const alive = useAlive();
  const tooLargeToRender =
    text.length > MAX_TEXT_HIGHLIGHT_LENGTH ||
    (blob !== undefined && blob.size > MAX_FILE_PREVIEW_BYTES);
  const [mode, setMode] = useState<Mode>(tooLargeToRender ? 'raw' : 'rendered');
  const activeMode = tooLargeToRender ? 'raw' : mode;
  const tabs = useRef<Partial<Record<Mode, HTMLButtonElement | null>>>({});
  const [{ pending, failed }, setProgress] = useState({ pending: false, failed: false });

  const renderedPage = useMemo(() => {
    if (activeMode !== 'rendered') return undefined;
    const html = renderLiveMarkdown(text, { commonMarkHtml: true }) ?? '';
    const sanitized = sanitizeCustomHtml(html, {
      ...sanitizeOptions,
      policy: MARKDOWN_VIEWER_SANITIZE_POLICY,
    });
    const content = parseHtml(
      sanitized,
      getReactCustomHtmlParser(client, undefined, {
        linkifyOpts: LINKIFY_OPTS,
        httpsImages: false,
        mxcImages: false,
        showLinkFavicons: false,
      })
    );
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

  const download = () => {
    if (pending) return;
    setProgress((previous) => ({ ...previous, pending: true }));
    // Retype the original bytes rather than re-encoding the decoded preview.
    const source = new Blob([blob ?? text], { type: DOWNLOAD_MIME_TYPE });
    saveFile(source, name, DOWNLOAD_MIME_TYPE).then(
      () => {
        if (alive()) setProgress({ pending: false, failed: false });
      },
      () => {
        if (alive()) setProgress({ pending: false, failed: true });
      }
    );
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
          onClick={download}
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
