import { Suspense } from 'react';
import { lazyPart, type PartLoadRetry } from '../../lib/lazyPart';
import type { AttachmentSource } from '../content/attachmentDownload';
import type { StructuredTextKind } from '../content/fileTextPreview';
import type { TextAttachmentSourceProps } from './TextAttachmentViewer';
import { AttachmentLoadStatus } from './AttachmentLoadStatus';

export type WorkbookViewerProps = Omit<
  TextAttachmentSourceProps,
  'text' | 'mode' | 'onModeChange'
> & { blob: Blob };

type ViewerSource = {
  name: string;
  source: AttachmentSource;
  embedded?: boolean;
  headerActions?: TextAttachmentSourceProps['headerActions'];
  requestClose: () => void;
};

function Unavailable(props: ViewerSource & PartLoadRetry) {
  const { retryLoad, name, source, ...status } = props;
  return (
    <AttachmentLoadStatus
      {...status}
      download={{ name, source }}
      retry={() => {
        void retryLoad().catch(() => undefined);
      }}
    />
  );
}

const Csv = lazyPart(() => import('./CsvViewer'), Unavailable);
const Json = lazyPart(() => import('./JsonViewer'), Unavailable);
const JsonLines = lazyPart(() => import('./JsonLinesViewer'), Unavailable);
const Xlsx = lazyPart(() => import('./XlsxViewer'), Unavailable);

export function StructuredTextViewer({
  kind,
  ...props
}: TextAttachmentSourceProps & { kind: StructuredTextKind }) {
  return (
    <Suspense fallback={<AttachmentLoadStatus {...props} />}>
      {kind === 'json' ? (
        <Json {...props} />
      ) : kind === 'jsonl' ? (
        <JsonLines {...props} />
      ) : (
        <Csv {...props} kind={kind} />
      )}
    </Suspense>
  );
}

export function LazyXlsxViewer(props: WorkbookViewerProps) {
  return (
    <Suspense fallback={<AttachmentLoadStatus {...props} />}>
      <Xlsx {...props} />
    </Suspense>
  );
}
