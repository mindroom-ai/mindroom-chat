import { useEffect, useEffectEvent, useState, type ReactNode, type RefObject } from 'react';
import { Spinner } from 'folds';
import { AttachmentDownloadChip } from '../viewers/AttachmentDownloadChip';
import { AttachmentLoadStatus } from '../viewers/AttachmentLoadStatus';
import { HtmlViewer } from '../viewers/HtmlViewer';
import { TextViewer } from '../viewers/TextViewer';
import { DockAttachmentButton, ViewerOverlay } from './FileContent';
import {
  cachedAttachmentSource,
  downloadPreviewBlob,
  type AttachmentSource,
} from './attachmentDownload';
import { describeAttachment, type DockedAttachmentKind } from '../viewers/attachmentDock';
import * as css from './FileRow.css';
import type { MatrixClient } from 'matrix-js-sdk';
import { MAX_TEXT_HIGHLIGHT_LENGTH } from '../../rich-text/code/codeHighlightLimits';
import { usePersistedDisclosure } from '../../ui/manualExpansionState';
import {
  decodeInlinePreviewText,
  MAX_HTML_PREVIEW_BYTES,
  MAX_TEXT_PREVIEW_BYTES,
  readHtmlPreviewBlob,
} from './fileTextPreview';
import {
  AttachmentByteLimitError,
  downloadCachedAttachment,
} from '../../event-store/cache/attachmentRepository';

const BYTE_LIMIT = Symbol('preview byte limit');
const MAX_FILE_PREVIEW_BYTES = 1024 * 1024;
type ManualRequest = 'preview' | 'full';
type AttachmentOpener = RefObject<HTMLButtonElement | null>;

type RenderTextViewerProps = {
  name: string;
  text: string;
  langName: string;
  requestClose: () => void;
  headerActions?: ReactNode;
};

export const inlineTextAttachmentKey = (
  client: MatrixClient,
  url: string,
  mimeType: string,
  encInfo: AttachmentSource['encInfo']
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
  standalonePaste = false,
  html = false,
  fallbackFocusTo,
  previewKey,
}: AttachmentSource & {
  client: MatrixClient;
  size?: number;
  autoPreview: boolean;
  standalonePaste?: boolean;
  html?: boolean;
  fallbackFocusTo?: AttachmentOpener;
  previewKey?: string;
}) {
  const source: AttachmentSource = { owner, url, mimeType, encInfo };
  const tooLarge = size !== undefined && size > MAX_FILE_PREVIEW_BYTES;
  const [manualPreview, setManualPreview] = usePersistedDisclosure(previewKey);
  const [requested, setRequested] = useState<ManualRequest | null | undefined>(() =>
    manualPreview && !tooLarge ? 'preview' : undefined
  );
  const [failed, setFailed] = useState<ManualRequest>();
  const [loaded, setLoaded] = useState<{ text: string } | 'binary' | 'oversize'>();
  const [autoOpened, setAutoOpened] = useState(false);
  const [viewer, setViewer] = useState<string | Blob | typeof BYTE_LIMIT>();
  const [returnFocusTo, setReturnFocusTo] = useState<AttachmentOpener>();
  const eligible =
    autoPreview && size !== undefined && size > 0 && size <= MAX_TEXT_HIGHLIGHT_LENGTH;
  // Undefined has not attempted a preview yet; null is idle after a click or a settled request.
  const request = requested === undefined && eligible ? 'auto' : requested;

  const load = useEffectEvent(async (intent: ManualRequest | 'auto', signal: AbortSignal) => {
    const cachedSource = cachedAttachmentSource(source);
    const maxBytes = intent === 'auto' ? MAX_TEXT_HIGHLIGHT_LENGTH : MAX_FILE_PREVIEW_BYTES;
    const fullOptions = { signal, maxBytes: MAX_TEXT_PREVIEW_BYTES };
    const options = intent === 'full' ? fullOptions : { signal, maxBytes };
    try {
      if (html) {
        const blob = await downloadPreviewBlob(client, source, signal, MAX_HTML_PREVIEW_BYTES);
        const preview = await readHtmlPreviewBlob(blob);
        if (!signal.aborted) {
          if (preview) setViewer(preview);
          else setLoaded('binary');
          setFailed(undefined);
        }
        return;
      }
      const blob = await downloadCachedAttachment(client, cachedSource, options).catch(
        (error: unknown) => {
          if (
            intent === 'preview' &&
            !signal.aborted &&
            error instanceof AttachmentByteLimitError
          ) {
            return downloadCachedAttachment(client, cachedSource, fullOptions);
          }
          throw error;
        }
      );
      if (signal.aborted) return;
      if (blob.size > MAX_TEXT_PREVIEW_BYTES)
        throw new AttachmentByteLimitError(MAX_TEXT_PREVIEW_BYTES);
      const bytes = await blob.arrayBuffer();
      if (signal.aborted) return;
      // Standalone pastes are UTF-8 text, even when they contain NULs.
      const text = standalonePaste
        ? new TextDecoder().decode(bytes)
        : decodeInlinePreviewText(bytes);
      const fitsInline = blob.size <= MAX_FILE_PREVIEW_BYTES;
      // Keep already-bounded standalone pastes available for reopening.
      const retainText = fitsInline || standalonePaste;
      setLoaded(text === undefined ? 'binary' : retainText ? { text } : 'oversize');
      if (intent === 'preview' && (text === undefined || !fitsInline)) setManualPreview(false);
      if (text !== undefined) {
        if (intent === 'full' || !fitsInline) setViewer(text);
        else if (intent === 'auto') setAutoOpened(true);
        else setManualPreview(true);
      }
      setFailed(undefined);
    } catch (error) {
      if (!signal.aborted && intent !== 'auto') {
        if (intent === 'preview') setManualPreview(false);
        if (error instanceof AttachmentByteLimitError) {
          setLoaded('oversize');
          setViewer(BYTE_LIMIT);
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
    canPreview &&
    ((text !== undefined && (manualPreview || (autoOpened && eligible))) ||
      request === 'auto' ||
      request === 'preview');
  const open = (intent: ManualRequest, opener: AttachmentOpener) => {
    setReturnFocusTo(opener);
    if (size !== undefined && size > (html ? MAX_HTML_PREVIEW_BYTES : MAX_TEXT_PREVIEW_BYTES))
      setViewer(BYTE_LIMIT);
    else if (intent === 'full' && text !== undefined) setViewer(text);
    else setRequested(intent);
  };
  const togglePreview = (opener: AttachmentOpener) => {
    if (drawerOpen) {
      setRequested(null);
      setManualPreview(false);
      setAutoOpened(false);
    } else if (text !== undefined) setManualPreview(true);
    else open('preview', opener);
  };
  const closeViewer = () => setViewer(undefined);
  const renderViewer = (
    name: string,
    langName: string,
    kind: DockedAttachmentKind = 'text',
    renderContent: (props: RenderTextViewerProps) => ReactNode = (props) => (
      <TextViewer
        {...props}
        headerActions={
          <>
            <AttachmentDownloadChip source={source} name={name} iconOnly />
            {props.headerActions}
          </>
        }
      />
    )
  ) => {
    if (viewer === undefined) return null;
    const descriptor = describeAttachment(
      source,
      kind,
      name,
      langName,
      typeof viewer === 'object' ? viewer.size : undefined
    );
    const props = {
      name,
      langName,
      requestClose: closeViewer,
      headerActions: <DockAttachmentButton descriptor={descriptor} />,
    };
    return (
      <ViewerOverlay
        label={name}
        onClose={closeViewer}
        focusDialog={viewer === BYTE_LIMIT}
        returnFocusTo={returnFocusTo}
        fallbackFocusTo={fallbackFocusTo}
      >
        {viewer === BYTE_LIMIT ? (
          <AttachmentLoadStatus requestClose={closeViewer} byteLimit download={{ name, source }} />
        ) : typeof viewer === 'string' ? (
          renderContent({ ...props, text: viewer })
        ) : (
          <HtmlViewer {...props} blob={viewer} source={source} />
        )}
      </ViewerOverlay>
    );
  };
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
