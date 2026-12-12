import { useTranslation } from 'react-i18next';
import { Icon, Icons, Text } from 'folds';
import { Chip } from '../../ui/glass/GlassPrimitives';
import { useAttachmentSave, type AttachmentSource } from '../content/attachmentDownload';

export function AttachmentDownloadChip({
  source,
  name,
}: {
  source: AttachmentSource;
  name: string;
}) {
  const { t } = useTranslation();
  const [downloadStatus, download] = useAttachmentSave(source, name);
  const pending = downloadStatus === 'loading';
  const failed = downloadStatus === 'error';
  return (
    <Chip
      before={<Icon src={failed ? Icons.Warning : Icons.Download} size="50" />}
      aria-busy={pending}
      disabled={pending}
      onClick={() => {
        download().catch(() => undefined);
      }}
      radii="300"
      variant={failed ? 'Critical' : 'Primary'}
    >
      <Text size="B300">
        {t(
          failed ? 'sharedUi.attachmentViewer.retryDownload' : 'sharedUi.attachmentViewer.download'
        )}
      </Text>
    </Chip>
  );
}
