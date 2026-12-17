import { Suspense, type ReactNode } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { MAX_TEXT_HIGHLIGHT_LENGTH } from '../../rich-text/code/codeHighlightLimits';
import type { InlineAttachmentPeekProps } from './InlineAttachmentPeek';
import { lazyPart, type PartLoadRetry } from '../../lib/lazyPart';
import type { StructuredTextKind } from '../content/fileTextPreview';
import type { TextAttachmentSourceProps } from './TextAttachmentViewer';
import { AttachmentLoadStatus } from './AttachmentLoadStatus';

type ViewerSource = Omit<TextAttachmentSourceProps, 'text' | 'mode' | 'onModeChange'>;
export type WorkbookViewerProps = ViewerSource & { blob: Blob };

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

const InlinePeek = lazyPart(
  () => import('./InlineAttachmentPeek'),
  ({ fallback }) => <>{fallback}</>
);

export function LazyInlineAttachmentPeek(
  props: InlineAttachmentPeekProps & { loading: ReactNode }
) {
  const { loading, ...peek } = props;
  if (peek.text.length > MAX_TEXT_HIGHLIGHT_LENGTH) return <>{peek.fallback}</>;
  return (
    <ErrorBoundary fallback={peek.fallback} resetKeys={[peek.kind, peek.text]}>
      <Suspense fallback={loading}>
        <InlinePeek {...peek} />
      </Suspense>
    </ErrorBoundary>
  );
}
