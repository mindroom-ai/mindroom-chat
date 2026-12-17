import { useCallback, useId, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import type { MatrixClient } from 'matrix-js-sdk';
import { Icon, IconButton, Icons, Spinner } from 'folds';
import type { EventAttachmentOwner } from '../../matrix/protocol/eventAttachments';
import { CodeBlockView } from '../../rich-text/code/CodeBlockView';
import { revealDirectionControls } from '../../ui/directional';
import { HtmlViewer } from '../viewers/HtmlViewer';
import { MarkdownViewer } from '../viewers/MarkdownViewer';
import { LazyInlineAttachmentPeek, StructuredTextViewer } from '../viewers/lazyAttachmentViewers';
import { FileContent } from './FileContent';
import {
  getFileLanguageName,
  getStructuredTextKind,
  isHtmlFile,
  isMarkdownFile,
  type StructuredTextKind,
} from './fileTextPreview';
import * as css from './FileRow.css';
import {
  InlineTextAttachmentLoading,
  inlineTextAttachmentKey,
  useInlineTextAttachment,
} from './useInlineTextAttachment';

const COLLAPSED_LINES = 5;

type InlineFilePreviewProps = {
  client: MatrixClient;
  body: string;
  mimeType: string;
  url: string;
  encInfo?: EncryptedAttachmentInfo;
  owner?: EventAttachmentOwner;
  size?: number;
  autoPreview: boolean;
  renderRow: (actions: ReactNode) => ReactNode;
  children: ReactNode;
};

/** A new attachment starts closed or auto-loading, never with the old attachment's text. */
export function InlineFilePreview(props: InlineFilePreviewProps) {
  const { client, body, url, mimeType, encInfo } = props;
  const structuredKind = getStructuredTextKind(body, mimeType);
  const key = `${inlineTextAttachmentKey(client, url, mimeType, encInfo)}\0${structuredKind ? '1' : '0'}`;
  return <TextFilePreview key={key} {...props} structuredKind={structuredKind} />;
}

function TextFilePreview({
  client,
  body,
  mimeType,
  url,
  encInfo,
  owner,
  size,
  autoPreview,
  renderRow,
  children,
  structuredKind,
}: InlineFilePreviewProps & { structuredKind: StructuredTextKind | undefined }) {
  const { t } = useTranslation();
  const drawerId = useId();
  const previewButton = useRef<HTMLButtonElement>(null);
  const openButton = useRef<HTMLButtonElement>(null);
  const eventId = owner?.eventId;
  const drawerRef = useCallback(
    (drawer: HTMLDivElement | null) => {
      if (!drawer) return undefined;
      return () => {
        const doc = drawer.ownerDocument;
        if (!drawer.contains(doc.activeElement)) return;
        const timeline = drawer.closest('[data-timeline-rows]');
        // Check focus before removal, but wait for the commit to finish: grouping can replace
        // the whole card. Only look for the same attachment within this timeline.
        queueMicrotask(() => {
          if (drawer.isConnected || doc.activeElement !== doc.body) return;
          const button =
            previewButton.current ??
            (eventId && timeline
              ? timeline.querySelector<HTMLButtonElement>(
                  `[data-file-preview-for="${CSS.escape(eventId)}"]`
                )
              : null);
          button?.focus({ preventScroll: true });
        });
      };
    },
    [eventId]
  );
  const html = !structuredKind && isHtmlFile(body, mimeType);
  // A complete send can remount the card under another parent. Keep the manual choice, not its text.
  const previewKey =
    owner && !html
      ? `attachment-preview:${JSON.stringify([
          owner.roomId,
          owner.eventId,
          url,
          mimeType,
          encInfo?.hashes?.sha256,
          !!structuredKind,
        ])}`
      : undefined;
  const media = useInlineTextAttachment({
    client,
    url,
    mimeType,
    encInfo,
    owner,
    size,
    autoPreview: autoPreview && !html,
    structured: structuredKind !== undefined,
    fallbackFocusTo: openButton,
    previewKey,
  });
  const { request, failed, text } = media;
  const drawerOpen = !html && media.drawerOpen;
  const previewLabel = t(
    drawerOpen ? 'sharedUi.fileContent.hidePreview' : 'sharedUi.fileContent.preview'
  );
  const fullViewLabel = t('sharedUi.fileContent.fullView');
  const openLabel = t('sharedUi.fileContent.openValue1', { value1: revealDirectionControls(body) });
  const language = getFileLanguageName(body, mimeType);
  const kind =
    structuredKind ?? (html ? 'html' : isMarkdownFile(body, mimeType) ? 'markdown' : 'text');
  const source = { owner, url, mimeType, encInfo };
  const Viewer = kind === 'html' ? HtmlViewer : kind === 'markdown' ? MarkdownViewer : undefined;
  const peekKind = kind === 'markdown' ? kind : structuredKind;
  const sourcePreview =
    text === undefined ? undefined : (
      <CodeBlockView
        source={text}
        language={language}
        label={language}
        collapsedLines={COLLAPSED_LINES}
        longLinesThreshold={COLLAPSED_LINES}
        embedded
      />
    );
  return (
    <>
      {renderRow(
        <FileContent mimeType={mimeType}>
          {!html && media.canPreview && (
            <IconButton
              ref={previewButton}
              size="300"
              radii="300"
              aria-label={previewLabel}
              data-message-disclosure-toggle=""
              data-file-preview-for={eventId}
              aria-expanded={drawerOpen}
              aria-controls={drawerOpen ? drawerId : undefined}
              title={previewLabel}
              variant={!drawerOpen && failed === 'preview' ? 'Critical' : 'SurfaceVariant'}
              disabled={request === 'full'}
              onClick={() => media.togglePreview(previewButton)}
            >
              <Icon size="100" src={drawerOpen ? Icons.ChevronTop : Icons.ChevronBottom} />
            </IconButton>
          )}
          {media.canOpen && (
            <IconButton
              ref={openButton}
              size="300"
              radii="300"
              title={fullViewLabel}
              aria-label={openLabel}
              aria-description={fullViewLabel}
              data-message-disclosure-toggle=""
              variant={!request && failed === 'full' ? 'Critical' : 'SurfaceVariant'}
              disabled={!!request}
              onClick={() => media.open('full', openButton)}
            >
              {request === 'full' ? (
                <Spinner size="100" variant="Secondary" />
              ) : (
                <Icon size="100" src={Icons.Eye} />
              )}
            </IconButton>
          )}
          {children}
        </FileContent>
      )}
      {drawerOpen && (
        <div ref={drawerRef} className={css.FilePreview} id={drawerId}>
          {text === undefined ? (
            <InlineTextAttachmentLoading />
          ) : peekKind ? (
            <LazyInlineAttachmentPeek
              kind={peekKind}
              name={body}
              text={text}
              fallback={sourcePreview}
              loading={<InlineTextAttachmentLoading />}
              onOpenFull={(opener) => media.open('full', opener)}
            />
          ) : (
            sourcePreview
          )}
        </div>
      )}
      {media.renderViewer(
        body,
        language,
        kind,
        structuredKind
          ? (props) => <StructuredTextViewer {...props} kind={structuredKind} source={source} />
          : Viewer
            ? (props) => <Viewer {...props} source={source} />
            : undefined
      )}
    </>
  );
}
