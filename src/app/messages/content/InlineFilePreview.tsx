import { useId, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import type { MatrixClient } from 'matrix-js-sdk';
import { Icon, Icons, Spinner } from 'folds';
import type { EventAttachmentOwner } from '../../matrix/protocol/eventAttachments';
import { CodeBlockView } from '../../rich-text/code/CodeBlockView';
import { revealDirectionControls } from '../../ui/directional';
import { IconButton } from '../../ui/glass/GlassPrimitives';
import { HtmlViewer } from '../viewers/HtmlViewer';
import { MarkdownViewer } from '../viewers/MarkdownViewer';
import { StructuredTextViewer } from '../viewers/lazyAttachmentViewers';
import { FileContent } from './FileContent';
import {
  getFileLanguageName,
  getStructuredTextKind,
  isHtmlFile,
  isMarkdownFile,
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
  const { client, url, mimeType, encInfo } = props;
  const key = inlineTextAttachmentKey(client, url, mimeType, encInfo);
  return <TextFilePreview key={key} {...props} />;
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
}: InlineFilePreviewProps) {
  const { t } = useTranslation();
  const drawerId = useId();
  const previewButton = useRef<HTMLButtonElement>(null);
  const openButton = useRef<HTMLButtonElement>(null);
  const structuredKind = getStructuredTextKind(body, mimeType);
  const html = !structuredKind && isHtmlFile(body, mimeType);
  const media = useInlineTextAttachment({
    client,
    url,
    mimeType,
    encInfo,
    owner,
    size,
    autoPreview: autoPreview && !html,
    structured: structuredKind !== undefined,
  });
  const { drawerOpen, request, failed, text } = media;
  const previewLabel = t(
    drawerOpen ? 'sharedUi.fileContent.hidePreview' : 'sharedUi.fileContent.preview'
  );
  const fullViewLabel = t('sharedUi.fileContent.fullView');
  const openLabel = t('sharedUi.fileContent.openValue1', { value1: revealDirectionControls(body) });
  const language = getFileLanguageName(body, mimeType);
  const kind =
    structuredKind ?? (html ? 'html' : isMarkdownFile(body, mimeType) ? 'markdown' : 'text');
  const Viewer = kind === 'html' ? HtmlViewer : kind === 'markdown' ? MarkdownViewer : undefined;
  return (
    <>
      {renderRow(
        <FileContent mimeType={mimeType}>
          {media.canPreview && (
            <IconButton
              ref={previewButton}
              size="300"
              radii="300"
              aria-label={previewLabel}
              data-message-disclosure-toggle=""
              aria-expanded={drawerOpen}
              aria-controls={drawerOpen ? drawerId : undefined}
              title={previewLabel}
              variant={!drawerOpen && failed === 'preview' ? 'Critical' : 'SurfaceVariant'}
              disabled={request === 'full'}
              onClick={() => media.togglePreview(previewButton)}
            >
              <Icon size="100" src={drawerOpen ? Icons.EyeBlind : Icons.Eye} />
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
                <Icon size="100" src={Icons.External} />
              )}
            </IconButton>
          )}
          {children}
        </FileContent>
      )}
      {drawerOpen && (
        <div className={css.FilePreview} id={drawerId}>
          {text === undefined ? (
            <InlineTextAttachmentLoading />
          ) : (
            <CodeBlockView
              source={text}
              language={language}
              label={language}
              collapsedLines={COLLAPSED_LINES}
              longLinesThreshold={COLLAPSED_LINES}
              embedded
            />
          )}
        </div>
      )}
      {media.renderViewer(
        body,
        language,
        kind,
        structuredKind
          ? (props) => (
              <StructuredTextViewer
                {...props}
                kind={structuredKind}
                source={{ owner, url, mimeType, encInfo }}
              />
            )
          : Viewer
            ? ({ name, text, requestClose, headerActions }) => (
                <Viewer
                  name={name}
                  text={text}
                  source={{ owner, url, mimeType, encInfo }}
                  requestClose={requestClose}
                  headerActions={headerActions}
                />
              )
            : undefined
      )}
    </>
  );
}
