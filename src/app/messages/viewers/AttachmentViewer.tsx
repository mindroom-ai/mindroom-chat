import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Box, Button, Spinner, Text } from 'folds';
import { downloadCachedAttachment } from '../../event-store/cache/attachmentRepository';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { DialogCloseButton } from '../../ui/DialogChrome';
import {
  cachedAttachmentSource,
  toPdfObjectUrl,
  useAttachmentObjectUrl,
} from '../content/attachmentDownload';
import { decodeInlinePreviewText } from '../content/fileTextPreview';
import { AttachmentDownloadChip } from './AttachmentDownloadChip';
import { HtmlViewer } from './HtmlViewer';
import { MarkdownViewer } from './MarkdownViewer';
import { PdfViewer } from './PdfViewer';
import { TextViewer } from './TextViewer';
import type { AttachmentDescriptor, AttachmentMode } from './attachmentDock';

type Props = {
  descriptor: AttachmentDescriptor;
  embedded?: boolean;
  mode?: AttachmentMode;
  onModeChange?: (mode: AttachmentMode) => void;
  headerActions?: ReactNode;
  requestClose: () => void;
};

function ViewerStatus({
  embedded,
  headerActions,
  requestClose,
  retry,
}: Props & { retry?: () => void }) {
  const { t } = useTranslation();
  return (
    <Box grow="Yes" alignItems="Center" justifyContent="Center" gap="300" aria-busy={!retry}>
      {retry ? (
        <>
          <Text role="alert">{t('sharedUi.fileContent.loadFailed')}</Text>
          <Button size="300" variant="Secondary" onClick={retry}>
            {t('sharedUi.attachmentViewer.retryLoad')}
          </Button>
        </>
      ) : (
        <Spinner size="200" variant="Secondary" />
      )}
      {headerActions}
      {!embedded && (
        <DialogCloseButton label={t('sharedUi.textViewer.close')} onClick={requestClose} />
      )}
    </Box>
  );
}

function PdfAttachment(props: Props) {
  const { descriptor, embedded, headerActions, requestClose } = props;
  const { src, load, status } = useAttachmentObjectUrl(descriptor.source, toPdfObjectUrl);
  useEffect(load, [load]);
  return src ? (
    <PdfViewer name={descriptor.name} src={src} {...{ embedded, headerActions, requestClose }} />
  ) : (
    <ViewerStatus {...props} retry={status === 'error' ? load : undefined} />
  );
}

function TextAttachment({ descriptor, ...props }: Props) {
  const client = useMatrixClient();
  const { name, kind, source, langName } = descriptor;
  const [loaded, setLoaded] = useState<{ text: string } | 'error'>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const read = async () => {
      try {
        const blob = await downloadCachedAttachment(client, cachedAttachmentSource(source), {
          signal,
        });
        if (signal.aborted) return;
        const text = decodeInlinePreviewText(await blob.arrayBuffer());
        if (!signal.aborted) setLoaded(text === undefined ? 'error' : { text });
      } catch {
        if (!signal.aborted) setLoaded('error');
      }
    };
    void read();
    return () => controller.abort();
  }, [attempt, client, source]);
  if (!loaded || loaded === 'error') {
    return (
      <ViewerStatus
        descriptor={descriptor}
        {...props}
        retry={
          loaded === 'error'
            ? () => {
                setLoaded(undefined);
                setAttempt((count) => count + 1);
              }
            : undefined
        }
      />
    );
  }
  if (kind === 'html')
    return <HtmlViewer name={name} source={source} text={loaded.text} {...props} />;
  if (kind === 'markdown')
    return <MarkdownViewer name={name} source={source} text={loaded.text} {...props} />;
  const { embedded, headerActions, requestClose } = props;
  return (
    <TextViewer
      name={name}
      langName={langName ?? 'plaintext'}
      text={loaded.text}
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
  const Viewer = props.descriptor.kind === 'pdf' ? PdfAttachment : TextAttachment;
  return <Viewer key={props.descriptor.key} {...props} />;
}
