import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AttachmentByteLimitError,
  downloadCachedAttachment,
} from '../../event-store/cache/attachmentRepository';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import {
  cachedAttachmentSource,
  sourceKey,
  toPdfObjectUrl,
  useAttachmentObjectUrl,
} from '../content/attachmentDownload';
import {
  decodeInlinePreviewText,
  MAX_STRUCTURED_TEXT_BYTES,
  MAX_XLSX_PREVIEW_BYTES,
} from '../content/fileTextPreview';
import { AttachmentDownloadChip } from './AttachmentDownloadChip';
import { AttachmentLoadStatus } from './AttachmentLoadStatus';
import { HtmlViewer } from './HtmlViewer';
import { MarkdownViewer } from './MarkdownViewer';
import { PdfViewer } from './PdfViewer';
import { TextViewer } from './TextViewer';
import { LazyXlsxViewer, StructuredTextViewer } from './lazyAttachmentViewers';
import type { AttachmentDescriptor, AttachmentMode } from './attachmentDock';

type Props = {
  descriptor: AttachmentDescriptor;
  embedded?: boolean;
  mode?: AttachmentMode;
  onModeChange?: (mode: AttachmentMode) => void;
  headerActions?: ReactNode;
  requestClose: () => void;
};

function PdfAttachment({ descriptor, embedded, headerActions, requestClose }: Props) {
  const { src, load, status } = useAttachmentObjectUrl(descriptor.source, toPdfObjectUrl);
  useEffect(load, [load]);
  return src ? (
    <PdfViewer name={descriptor.name} src={src} {...{ embedded, headerActions, requestClose }} />
  ) : (
    <AttachmentLoadStatus
      {...{ embedded, headerActions, requestClose }}
      retry={status === 'error' ? load : undefined}
    />
  );
}

function usePreviewLoad<T>(
  source: AttachmentDescriptor['source'],
  read: (blob: Blob) => Promise<T>,
  maxBytes?: number
) {
  const client = useMatrixClient();
  const key = sourceKey(source);
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const [loaded, setLoaded] = useState<{ data: T } | 'error' | 'tooLarge'>();
  const [previousKey, setPreviousKey] = useState(key);
  const [attempt, setAttempt] = useState(0);
  // Reset before rendering the new source, not after committing its preview.
  if (previousKey !== key) {
    setPreviousKey(key);
    setLoaded(undefined);
  }
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const load = async () => {
      try {
        const blob = await downloadCachedAttachment(
          client,
          cachedAttachmentSource(sourceRef.current),
          maxBytes === undefined ? { signal } : { signal, maxBytes }
        );
        signal.throwIfAborted();
        if (maxBytes !== undefined && blob.size > maxBytes)
          throw new AttachmentByteLimitError(maxBytes);
        const data = await read(blob);
        if (!signal.aborted) setLoaded({ data });
      } catch (error) {
        if (!signal.aborted)
          setLoaded(error instanceof AttachmentByteLimitError ? 'tooLarge' : 'error');
      }
    };
    void load();
    return () => controller.abort();
  }, [attempt, client, key, maxBytes, read]);
  const retry =
    loaded === 'error'
      ? () => {
          setLoaded(undefined);
          setAttempt((count) => count + 1);
        }
      : undefined;
  return { loaded, retry };
}

const readText = async (blob: Blob): Promise<string> => {
  const text = decodeInlinePreviewText(await blob.arrayBuffer());
  if (text === undefined) throw new Error('Not a text attachment');
  return text;
};
const keepBlob = (blob: Blob) => Promise.resolve(blob);

function XlsxAttachment({ descriptor, ...props }: Props) {
  const { t } = useTranslation();
  const { name, source } = descriptor;
  const { loaded, retry } = usePreviewLoad(source, keepBlob, MAX_XLSX_PREVIEW_BYTES);
  if (typeof loaded === 'object')
    return <LazyXlsxViewer {...props} name={name} source={source} blob={loaded.data} />;
  return (
    <AttachmentLoadStatus
      {...props}
      retry={retry}
      download={{ name, source }}
      message={loaded === 'tooLarge' ? t('sharedUi.attachmentViewer.previewByteLimit') : undefined}
    />
  );
}

function TextAttachment({ descriptor, ...props }: Props) {
  const { t } = useTranslation();
  const { name, kind, source, langName } = descriptor;
  const structured = kind === 'csv' || kind === 'tsv' || kind === 'json' || kind === 'jsonl';
  const { loaded, retry } = usePreviewLoad(
    source,
    readText,
    structured ? MAX_STRUCTURED_TEXT_BYTES : undefined
  );
  if (typeof loaded !== 'object') {
    return (
      <AttachmentLoadStatus
        {...props}
        retry={retry}
        download={structured && loaded ? { name, source } : undefined}
        message={
          loaded === 'tooLarge' ? t('sharedUi.attachmentViewer.previewByteLimit') : undefined
        }
      />
    );
  }
  const text = loaded.data;
  if (structured) return <StructuredTextViewer {...props} {...{ kind, name, source, text }} />;
  if (kind === 'html') return <HtmlViewer {...{ name, text, source }} {...props} />;
  if (kind === 'markdown') return <MarkdownViewer {...{ name, text, source }} {...props} />;
  const { embedded, headerActions, requestClose } = props;
  return (
    <TextViewer
      name={name}
      langName={langName ?? 'plaintext'}
      text={text}
      embedded={embedded}
      requestClose={requestClose}
      headerActions={
        <>
          {headerActions}
          <AttachmentDownloadChip source={source} name={name} />
        </>
      }
    />
  );
}

/** The room's viewers own their decoded content and object URLs, independently of timeline rows. */
export function AttachmentViewer(props: Props) {
  const { kind, key } = props.descriptor;
  const Viewer = kind === 'pdf' ? PdfAttachment : kind === 'xlsx' ? XlsxAttachment : TextAttachment;
  return <Viewer key={key} {...props} />;
}
