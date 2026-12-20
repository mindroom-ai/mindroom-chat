import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AttachmentByteLimitError } from '../../event-store/cache/attachmentRepository';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import {
  downloadPreviewBlob,
  toPdfObjectUrl,
  useAttachmentObjectUrl,
} from '../content/attachmentDownload';
import {
  decodeInlinePreviewText,
  MAX_HTML_PREVIEW_BYTES,
  MAX_TEXT_PREVIEW_BYTES,
  MAX_XLSX_PREVIEW_BYTES,
  readHtmlPreviewBlob,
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
  { key, source, size }: AttachmentDescriptor,
  read: (blob: Blob) => Promise<T | undefined>,
  maxBytes: number
) {
  const client = useMatrixClient();
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const [loaded, setLoaded] = useState<{ data: T } | 'error' | 'tooLarge'>();
  const [attempt, setAttempt] = useState(0);
  const oversized = size !== undefined && size > maxBytes;
  useEffect(() => {
    if (oversized) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    const load = async () => {
      try {
        const blob = await downloadPreviewBlob(client, sourceRef.current, signal, maxBytes);
        const data = await read(blob);
        if (!signal.aborted) setLoaded(data === undefined ? 'error' : { data });
      } catch (error) {
        if (!signal.aborted)
          setLoaded(error instanceof AttachmentByteLimitError ? 'tooLarge' : 'error');
      }
    };
    void load();
    return () => controller.abort();
  }, [attempt, client, key, maxBytes, oversized, read]);
  const retry =
    !oversized && loaded === 'error'
      ? () => {
          setLoaded(undefined);
          setAttempt((count) => count + 1);
        }
      : undefined;
  return { loaded: oversized ? ('tooLarge' as const) : loaded, retry };
}

const readText = async (blob: Blob): Promise<string> => {
  const text = decodeInlinePreviewText(await blob.arrayBuffer());
  if (text === undefined) throw new Error('Not a text attachment');
  return text;
};
const keepBlob = (blob: Blob) => Promise.resolve(blob);

function XlsxAttachment({ descriptor, ...props }: Props) {
  const { name, source } = descriptor;
  const { loaded, retry } = usePreviewLoad(descriptor, keepBlob, MAX_XLSX_PREVIEW_BYTES);
  if (typeof loaded === 'object')
    return <LazyXlsxViewer {...props} name={name} source={source} blob={loaded.data} />;
  return (
    <AttachmentLoadStatus
      {...props}
      retry={retry}
      download={{ name, source }}
      byteLimit={loaded === 'tooLarge'}
    />
  );
}

function HtmlAttachment({ descriptor, ...props }: Props) {
  // A dock or popout opened directly in Raw never retries at the renderer's larger limit.
  const [limit] = useState(() =>
    props.mode === 'raw' ? MAX_TEXT_PREVIEW_BYTES : MAX_HTML_PREVIEW_BYTES
  );
  const { name, source } = descriptor;
  const { loaded, retry } = usePreviewLoad(descriptor, readHtmlPreviewBlob, limit);
  if (typeof loaded === 'object')
    return <HtmlViewer {...props} {...{ name, source }} blob={loaded.data} />;
  return (
    <AttachmentLoadStatus
      {...props}
      retry={retry}
      download={{ name, source }}
      byteLimit={loaded === 'tooLarge'}
    />
  );
}

function TextAttachment({ descriptor, ...props }: Props) {
  const { name, kind, source, langName } = descriptor;
  const structured = kind === 'csv' || kind === 'tsv' || kind === 'json' || kind === 'jsonl';
  const { loaded, retry } = usePreviewLoad(descriptor, readText, MAX_TEXT_PREVIEW_BYTES);
  if (typeof loaded !== 'object') {
    return (
      <AttachmentLoadStatus
        {...props}
        retry={retry}
        download={loaded === 'tooLarge' || (structured && loaded) ? { name, source } : undefined}
        byteLimit={loaded === 'tooLarge'}
      />
    );
  }
  const text = loaded.data;
  if (structured) return <StructuredTextViewer {...props} {...{ kind, name, source, text }} />;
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
          <AttachmentDownloadChip source={source} name={name} iconOnly />
          {headerActions}
        </>
      }
    />
  );
}

/** The room's viewers own their decoded content and object URLs, independently of timeline rows. */
export function AttachmentViewer(props: Props) {
  const { kind, key } = props.descriptor;
  const Viewer =
    kind === 'pdf'
      ? PdfAttachment
      : kind === 'xlsx'
        ? XlsxAttachment
        : kind === 'html'
          ? HtmlAttachment
          : TextAttachment;
  return <Viewer key={key} {...props} />;
}
