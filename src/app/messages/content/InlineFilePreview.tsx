import { useId, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import type { MatrixClient } from 'matrix-js-sdk';
import { Icon, Icons, Spinner } from 'folds';
import type { EventAttachmentOwner } from '../../matrix/protocol/eventAttachments';
import { CodeBlockView } from '../../rich-text/code/CodeBlockView';
import { revealDirectionControls } from '../../ui/directional';
import { IconButton } from '../../ui/glass/GlassPrimitives';
import { FileContent } from './FileContent';
import { getFileLanguageName } from './fileTextPreview';
import * as css from './FileRow.css';
import {
  InlineTextAttachmentLoading,
  InlineTextAttachmentViewer,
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
  const {
    text,
    request,
    failed,
    canPreview,
    drawerOpen,
    togglePreview,
    canOpen,
    openViewer,
    viewerText,
    closeViewer,
  } = useInlineTextAttachment({ client, url, mimeType, encInfo, owner, size, autoPreview });
  const previewLabel = t(
    drawerOpen ? 'sharedUi.fileContent.hidePreview' : 'sharedUi.fileContent.preview'
  );
  const fullViewLabel = t('sharedUi.fileContent.fullView');
  const openLabel = t('sharedUi.fileContent.openValue1', { value1: revealDirectionControls(body) });
  const language = getFileLanguageName(body, mimeType);
  return (
    <>
      {renderRow(
        <FileContent mimeType={mimeType}>
          {canPreview && (
            <IconButton
              size="300"
              radii="300"
              aria-label={previewLabel}
              aria-expanded={drawerOpen}
              aria-controls={drawerOpen ? drawerId : undefined}
              title={previewLabel}
              variant={!drawerOpen && failed === 'preview' ? 'Critical' : 'SurfaceVariant'}
              disabled={request === 'full'}
              onClick={togglePreview}
            >
              <Icon size="100" src={drawerOpen ? Icons.EyeBlind : Icons.Eye} />
            </IconButton>
          )}
          {canOpen && (
            <IconButton
              size="300"
              radii="300"
              title={fullViewLabel}
              aria-label={openLabel}
              aria-description={fullViewLabel}
              variant={!request && failed === 'full' ? 'Critical' : 'SurfaceVariant'}
              disabled={!!request}
              onClick={openViewer}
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
      <InlineTextAttachmentViewer {...{ body, language, viewerText, closeViewer }} />
    </>
  );
}
