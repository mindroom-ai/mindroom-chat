import { KitButton } from '../../ui/kit/Button';
import { TextField } from '../../ui/kit/TextField';
import { FormEvent, useState } from 'react';
import { useImagePackTranslation } from './useImagePackTranslation';
import { Avatar, AvatarFallback, AvatarImage, Box, Icon, Icons, Spinner, Text, color } from 'folds';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useMediaAuthentication } from '../../matrix/hooks/useMediaAuthentication';
import { useAvatarImage } from '../../avatars/useAvatarImage';
import { mxcUrlToHttp } from '../../matrix/matrix';
import { selectFile } from '../../lib/dom';
import type { PackMetaChanges } from './packDraft';

/** The pack's avatar at `size` pixels, or a sticker icon while it has none. */
export function PackAvatar({
  mxc,
  name,
  size,
}: {
  mxc?: string;
  name: string;
  size: '300' | '400' | '500';
}) {
  const client = useMatrixClient();
  const authenticated = useMediaAuthentication();
  const src = mxc
    ? (mxcUrlToHttp(client, mxc, authenticated, 96, 96, 'crop') ?? undefined)
    : undefined;
  const { imageSrc, onImageError } = useAvatarImage(src, client);
  return (
    <Avatar size={size} radii="300">
      {imageSrc ? (
        <AvatarImage src={imageSrc} alt={name} onError={onImageError} />
      ) : (
        <AvatarFallback
          style={{ backgroundColor: color.Secondary.Container, color: color.Secondary.OnContainer }}
        >
          <Icon src={Icons.Sticker} />
        </AvatarFallback>
      )}
    </Avatar>
  );
}

type PackMetaEditorProps = {
  meta: PackMetaChanges;
  canEdit: boolean;
  isSaving: () => boolean;
  avatarUploading: boolean;
  uploadDisabled: boolean;
  runUpload: (work: (isCurrent: () => boolean) => Promise<void>) => Promise<void>;
  abandonUpload: () => void;
  onSave: (changes: PackMetaChanges) => void;
  onCancel: () => void;
};

/**
 * Edits the pack's name, attribution and avatar. Save puts the changes into the pending edits,
 * which Apply Changes then sends with the rest.
 */
export function PackMetaEditor({
  meta,
  canEdit,
  isSaving,
  avatarUploading,
  uploadDisabled,
  runUpload,
  abandonUpload,
  onSave,
  onCancel,
}: PackMetaEditorProps) {
  const { t, packText } = useImagePackTranslation();
  const client = useMatrixClient();
  const [name, setName] = useState(meta.display_name ?? '');
  const [attribution, setAttribution] = useState(meta.attribution ?? '');
  const [avatarUrl, setAvatarUrl] = useState(meta.avatar_url);
  const [failed, setFailed] = useState(false);

  const uploadAvatar = () =>
    runUpload(async (isCurrent) => {
      setFailed(false);
      try {
        const file = await selectFile('image/*');
        if (!file || !isCurrent()) return;
        const { content_uri: mxc } = await client.uploadContent(file, {
          name: file.name,
          type: file.type,
        });
        if (isCurrent()) setAvatarUrl(mxc);
      } catch {
        if (isCurrent()) setFailed(true);
      }
    });

  const changeAvatar = (mxc: string | undefined) => {
    if (isSaving() || !canEdit) return;
    abandonUpload();
    setFailed(false);
    setAvatarUrl(mxc);
  };

  const submit = (evt: FormEvent<HTMLFormElement>) => {
    evt.preventDefault();
    onSave({ display_name: name, attribution, avatar_url: avatarUrl });
  };

  return (
    <Box as="form" direction="Column" gap="400" onSubmit={submit}>
      <Box alignItems="Center" gap="300">
        <PackAvatar mxc={avatarUrl} name={name} size="500" />
        <Box direction="Column" gap="200">
          <Text size="L400">{t('sharedUi.packMeta.packAvatar')}</Text>
          <Box gap="200" wrap="Wrap">
            <KitButton
              type="button"
              disabled={!canEdit || uploadDisabled}
              before={avatarUploading ? <Spinner size="100" variant="Secondary" /> : undefined}
              onClick={() => void uploadAvatar()}
            >
              <Text as="span" size="B300">
                {t('sharedUi.packMeta.upload')}
              </Text>
            </KitButton>
            {canEdit && avatarUrl !== meta.avatar_url && (
              <KitButton type="button" fill="None" onClick={() => changeAvatar(meta.avatar_url)}>
                <Text as="span" size="B300">
                  {t('sharedUi.packMeta.reset')}
                </Text>
              </KitButton>
            )}
            {canEdit && avatarUrl && (
              <KitButton
                type="button"
                tone="critical"
                fill="None"
                onClick={() => changeAvatar(undefined)}
              >
                <Text as="span" size="B300">
                  {t('sharedUi.packMeta.remove')}
                </Text>
              </KitButton>
            )}
          </Box>
        </Box>
      </Box>
      {failed && (
        <Text size="T200" role="alert" style={{ color: color.Critical.Main }}>
          {packText('uploadFailed')}
        </Text>
      )}
      <Box direction="Column" gap="100">
        <Text as="label" size="L400" htmlFor="image-pack-name">
          {t('sharedUi.packMeta.name')}
        </Text>
        <TextField
          id="image-pack-name"
          value={name}
          readOnly={!canEdit}
          onChange={(evt) => setName(evt.currentTarget.value)}
          autoFocus
        />
      </Box>
      <Box direction="Column" gap="100">
        <Text as="label" size="L400" htmlFor="image-pack-attribution">
          {t('sharedUi.packMeta.attribution')}
        </Text>
        <TextField
          id="image-pack-attribution"
          value={attribution}
          readOnly={!canEdit}
          onChange={(evt) => setAttribution(evt.currentTarget.value)}
        />
      </Box>
      <Box gap="200" justifyContent="End">
        <KitButton type="button" onClick={onCancel}>
          <Text as="span" size="B300">
            {t('sharedUi.packMeta.cancel')}
          </Text>
        </KitButton>
        <KitButton fill="Solid" type="submit" tone="success" disabled={!canEdit || avatarUploading}>
          <Text as="span" size="B300">
            {t('sharedUi.packMeta.save')}
          </Text>
        </KitButton>
      </Box>
    </Box>
  );
}
