import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Box, Spinner, Text } from 'folds';
import type { AttachmentSource } from '../content/attachmentDownload';
import { DialogCloseButton } from '../../ui/DialogChrome';
import { Chip } from '../../ui/glass/GlassPrimitives';
import { AttachmentDownloadChip } from './AttachmentDownloadChip';
import * as css from './AttachmentViewer.css';

type Props = {
  embedded?: boolean;
  headerActions?: ReactNode;
  requestClose: () => void;
  retry?: () => void;
  byteLimit?: boolean;
  download?: { name: string; source: AttachmentSource };
};

export function AttachmentLoadStatus({
  embedded,
  headerActions,
  requestClose,
  retry,
  byteLimit,
  download,
}: Props) {
  const { t } = useTranslation();
  return (
    <Box
      className={css.LoadStatus}
      grow="Yes"
      alignItems="Center"
      justifyContent="Center"
      gap="300"
      aria-busy={!byteLimit && !retry}
    >
      {byteLimit || retry ? (
        <Text role="alert">
          {t(
            byteLimit
              ? 'sharedUi.attachmentViewer.previewByteLimit'
              : 'sharedUi.fileContent.loadFailed'
          )}
        </Text>
      ) : (
        <Spinner size="200" variant="Secondary" />
      )}
      {retry && (
        <Chip variant="Secondary" onClick={retry}>
          {t('sharedUi.attachmentViewer.retryLoad')}
        </Chip>
      )}
      {download && <AttachmentDownloadChip {...download} />}
      {headerActions}
      {!embedded && (
        <DialogCloseButton label={t('sharedUi.textViewer.close')} onClick={requestClose} />
      )}
    </Box>
  );
}
