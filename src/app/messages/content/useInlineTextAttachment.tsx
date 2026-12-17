import { useEffect, useEffectEvent, useState, type ReactNode, type RefObject } from 'react';
import { Spinner } from 'folds';
import { AttachmentLoadStatus } from '../viewers/AttachmentLoadStatus';
import { TextViewer } from '../viewers/TextViewer';
import { DockAttachmentButton, ViewerOverlay, type RenderTextViewerProps } from './FileContent';
import { cachedAttachmentSource } from './attachmentDownload';
import { describeAttachment, type DockedAttachmentKind } from '../viewers/attachmentDock';
import * as css from './FileRow.css';
import type { MatrixClient } from 'matrix-js-sdk';
import type { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import type { EventAttachmentOwner } from '../../matrix/protocol/eventAttachments';
import { MAX_TEXT_HIGHLIGHT_LENGTH } from '../../rich-text/code/codeHighlightLimits';
import { usePersistedDisclosure } from '../../ui/manualExpansionState';
import { decodeInlinePreviewText, MAX_STRUCTURED_TEXT_BYTES } from './fileTextPreview';
import {
  AttachmentByteLimitError,
  downloadCachedAttachment,
} from '../../event-store/cache/attachmentRepository';

const BYTE_LIMIT = Symbol('preview byte limit');
const MAX_FILE_PREVIEW_BYTES = 1024 * 1024;
type ManualRequest = 'preview' | 'full';
type AttachmentOpener = RefObject<HTMLButtonElement | null>;

export const inlineTextAttachmentKey = (
  client: MatrixClient,
  url: string,
  mimeType: string,
  encInfo: EncryptedAttachmentInfo | undefined
): string =>
  JSON.stringify([
    client.getHomeserverUrl(),
    client.getUserId(),
    url,
    mimeType,
    encInfo?.v,
    encInfo?.iv,
    encInfo?.key,
    encInfo?.hashes?.sha256,
  ]);

export function useInlineTextAttachment({
  client,
  url,
  mimeType,
  encInfo,
  owner,
  size,
  autoPreview,
  structured = false,
  fallbackFocusTo,
  previewKey,
}: {
  client: MatrixClient;
  url: string;
  mimeType: string;
  encInfo?: EncryptedAttachmentInfo;
  owner?: EventAttachmentOwner;
  size?: number;
  autoPreview: boolean;
  structured?: boolean;
  fallbackFocusTo?: AttachmentOpener;
  previewKey?: string;
}) {
  const [manualPreview, setManualPreview] = usePersistedDisclosure(previewKey);
  const [requested, setRequested] = useState<ManualRequest | null | undefined>(() =>
    manualPreview ? 'preview' : undefined
  );
  const [failed, setFailed] = useState<ManualRequest>();
  const [loaded, setLoaded] = useState<{ text: string } | 'binary' | 'oversize'>();
  const [autoOpened, setAutoOpened] = useState(false);
  const [viewerText, setViewerText] = useState<string | typeof BYTE_LIMIT>();
  const [returnFocusTo, setReturnFocusTo] = useState<AttachmentOpener>();
  const tooLarge = size !== undefined && size > MAX_FILE_PREVIEW_BYTES;
  const eligible =
    autoPreview && size !== undefined && size > 0 && size <= MAX_TEXT_HIGHLIGHT_LENGTH;
  // Undefined has not attempted a preview yet; null is idle after a click or a settled request.
  const request = requested === undefined && eligible ? 'auto' : requested;

  const load = useEffectEvent(async (intent: ManualRequest | 'auto', signal: AbortSignal) => {
    const source = cachedAttachmentSource({ owner, url, mimeType, encInfo });
    const maxBytes = intent === 'auto' ? MAX_TEXT_HIGHLIGHT_LENGTH : MAX_FILE_PREVIEW_BYTES;
    const fullOptions = structured ? { signal, maxBytes: MAX_STRUCTURED_TEXT_BYTES } : { signal };
    const options = intent === 'full' ? fullOptions : { signal, maxBytes };
    try {
      const blob = await downloadCachedAttachment(client, source, options).catch(
        (error: unknown) => {
          if (
            intent === 'preview' &&
            !signal.aborted &&
            error instanceof AttachmentByteLimitError
          ) {
            return downloadCachedAttachment(client, source, fullOptions);
          }
          throw error;
        }
      );
      if (signal.aborted) return;
      if (structured && blob.size > MAX_STRUCTURED_TEXT_BYTES)
        throw new AttachmentByteLimitError(MAX_STRUCTURED_TEXT_BYTES);
      const bytes = await blob.arrayBuffer();
      if (signal.aborted) return;
      const text = decodeInlinePreviewText(bytes);
      const fits = blob.size <= MAX_FILE_PREVIEW_BYTES;
      setLoaded(text === undefined ? 'binary' : fits ? { text } : 'oversize');
      if (intent === 'preview' && (text === undefined || !fits)) setManualPreview(false);
      if (text !== undefined) {
        if (intent === 'full' || !fits) setViewerText(text);
        else if (intent === 'auto') setAutoOpened(true);
      }
      setFailed(undefined);
    } catch (error) {
      if (!signal.aborted && intent !== 'auto') {
        if (intent === 'preview') setManualPreview(false);
        if (structured && error instanceof AttachmentByteLimitError) {
          setLoaded('oversize');
          setViewerText(BYTE_LIMIT);
          setFailed(undefined);
        } else setFailed(intent);
      }
    } finally {
      if (!signal.aborted) setRequested(null);
    }
  });

  useEffect(() => {
    if (!request) return undefined;
    const controller = new AbortController();
    void load(request, controller.signal);
    return () => controller.abort();
  }, [client, request]);

  const text = typeof loaded === 'object' ? loaded.text : undefined;
  const canPreview = !tooLarge && typeof loaded !== 'string';
  // Revoking auto-preview hides only an automatic opening, not the already loaded source.
  const drawerOpen =
    (text !== undefined && (manualPreview || (autoOpened && eligible))) ||
    request === 'auto' ||
    (request === 'preview' && canPreview);
  const open = (intent: ManualRequest, opener: AttachmentOpener) => {
    setReturnFocusTo(opener);
    if (intent === 'full' && text !== undefined) setViewerText(text);
    else {
      if (intent === 'preview') setManualPreview(true);
      setRequested(intent);
    }
  };
  const togglePreview = (opener: AttachmentOpener) => {
    if (drawerOpen) {
      setRequested(null);
      setManualPreview(false);
      setAutoOpened(false);
    } else if (text !== undefined) setManualPreview(true);
    else open('preview', opener);
  };
  const closeViewer = () => setViewerText(undefined);
  const renderViewer = (
    name: string,
    langName: string,
    kind: DockedAttachmentKind = 'text',
    renderContent: (props: RenderTextViewerProps) => ReactNode = (props) => (
      <TextViewer {...props} />
    )
  ) =>
    viewerText !== undefined && (
      <ViewerOverlay
        label={name}
        onClose={closeViewer}
        returnFocusTo={returnFocusTo}
        fallbackFocusTo={fallbackFocusTo}
      >
        {viewerText === BYTE_LIMIT ? (
          <AttachmentLoadStatus
            requestClose={closeViewer}
            byteLimit
            download={{ name, source: { owner, url, mimeType, encInfo } }}
          />
        ) : (
          renderContent({
            name,
            text: viewerText,
            langName,
            requestClose: closeViewer,
            headerActions: (
              <DockAttachmentButton
                descriptor={describeAttachment(
                  { owner, url, mimeType, encInfo },
                  kind,
                  name,
                  langName
                )}
              />
            ),
          })
        )}
      </ViewerOverlay>
    );
  return {
    request,
    failed,
    text,
    canPreview,
    drawerOpen,
    togglePreview,
    canOpen: loaded !== 'binary',
    open,
    renderViewer,
  };
}

export function InlineTextAttachmentLoading() {
  return (
    <div className={css.FilePreviewLoading} aria-busy="true">
      <Spinner size="100" variant="Secondary" />
    </div>
  );
}
