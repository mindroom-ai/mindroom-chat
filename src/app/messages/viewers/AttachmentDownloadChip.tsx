import { useTranslation } from 'react-i18next';
import { Icon, Icons, Spinner, Text } from 'folds';
import { Chip, IconButton } from '../../ui/glass/GlassPrimitives';
import { useAttachmentSave, type AttachmentSource } from '../content/attachmentDownload';

export function AttachmentDownloadChip({
  source,
  name,
  iconOnly,
}: {
  source: AttachmentSource;
  name: string;
  iconOnly?: boolean;
}) {
  const { t } = useTranslation();
  const [downloadStatus, download] = useAttachmentSave(source, name);
  const pending = downloadStatus === 'loading';
  const failed = downloadStatus === 'error';
  const label = t(
    failed ? 'sharedUi.attachmentViewer.retryDownload' : 'sharedUi.attachmentViewer.download'
  );
  const icon = failed ? Icons.Warning : Icons.Download;
  const buttonProps = {
    'aria-busy': pending,
    disabled: pending,
    onClick: () => {
      download().catch(() => undefined);
    },
  };
  if (iconOnly) {
    return (
      <IconButton
        {...buttonProps}
        type="button"
        size="300"
        aria-label={label}
        title={label}
        variant={failed ? 'Critical' : 'SurfaceVariant'}
      >
        {pending ? <Spinner size="100" variant="Secondary" /> : <Icon src={icon} size="200" />}
      </IconButton>
    );
  }
  return (
    <Chip
      {...buttonProps}
      before={<Icon src={icon} size="50" />}
      radii="300"
      variant={failed ? 'Critical' : 'Primary'}
    >
      <Text size="B300">{label}</Text>
    </Chip>
  );
}
