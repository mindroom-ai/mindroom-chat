import { Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { ownDirectionLine } from '../ui/directional';
import { KitButton, type KitButtonProps } from '../ui/kit/Button';
import * as css from './ProfilesDialog.css';
import type { ProfileRow } from './useDesktopProfiles';

export const ProfileButton = (props: KitButtonProps) => (
  <KitButton className={css.Control} size="sm" {...props} />
);

export function SeparateAppsList({
  list,
  currentId,
  busy,
  onOpen,
  onEdit,
}: {
  list: ProfileRow[];
  currentId: string;
  busy: boolean;
  onOpen: (id: string) => void;
  onEdit: (row: ProfileRow, opener: HTMLElement) => void;
}) {
  const { t } = useTranslation();
  return (
    <ul className={css.ProfileList}>
      {list.map((row) => (
        <li className={css.Row} key={row.id}>
          <img className={css.Icon} src={row.previewDataUrl} alt="" />
          <div className={css.Name}>
            <Text size="B400" truncate title={row.name} {...ownDirectionLine}>
              {row.name}
            </Text>
            {row.id === currentId && (
              <Text as="span" size="T200" priority="300" className={css.Current}>
                <Icon size="50" src={Icons.Check} aria-hidden />
                {t('featureUi.desktopProfiles.current')}
              </Text>
            )}
          </div>
          <div className={css.RowActions}>
            {row.id !== currentId && (
              <ProfileButton fill="None" disabled={busy} onClick={() => onOpen(row.id)}>
                {t('featureUi.desktopProfiles.open')}
              </ProfileButton>
            )}
            <ProfileButton
              fill="None"
              disabled={busy}
              onClick={(event) => onEdit(row, event.currentTarget)}
            >
              {t('featureUi.desktopProfiles.edit')}
            </ProfileButton>
          </div>
        </li>
      ))}
    </ul>
  );
}
