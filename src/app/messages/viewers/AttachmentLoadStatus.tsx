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
  message?: string;
  download?: { name: string; source: AttachmentSource };
};

export function AttachmentLoadStatus({
  embedded,
  headerActions,
  requestClose,
  retry,
  message,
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
      aria-busy={!message && !retry}
    >
      {message || retry ? (
        <Text role="alert">{message ?? t('sharedUi.fileContent.loadFailed')}</Text>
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
