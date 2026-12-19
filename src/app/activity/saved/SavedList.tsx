import { useTranslation } from 'react-i18next';
import { useState } from 'react';
import { Text } from 'folds';
import { KitButton } from '../../ui/kit/Button';
import { useSavedMessageItems, useToggleSaveMessage } from '../../messages/saved/useSavedMessages';
import * as css from '../ActivityList.css';
import { SavedRow } from './SavedRow';

const PAGE_SIZE = 25;

export function SavedList({ onNavigate }: { onNavigate?: () => void }) {
  const { t } = useTranslation();
  const { items, unsupportedVersion } = useSavedMessageItems();
  const { toggleSave, error } = useToggleSaveMessage();
  const [limit, setLimit] = useState(PAGE_SIZE);
  const problem = unsupportedVersion ? 'unsupportedVersion' : error;
  return (
    <>
      {problem && (
        <div className={css.Footer} role="status">
          <Text size="T200">{t(`featureUi.savedMessages.${problem}`)}</Text>
        </div>
      )}
      {items.length === 0 ? (
        <div className={css.Empty}>
          <Text size="T300">{t('featureUi.savedMessages.empty')}</Text>
        </div>
      ) : (
        <div role="list" aria-label={t('featureUi.savedMessages.tab')} className={css.Rows}>
          {items.slice(0, limit).map((item) => (
            <SavedRow
              key={item.event_id}
              item={item}
              readOnly={unsupportedVersion}
              onNavigate={onNavigate}
              onRemove={(reference) => void toggleSave(reference)}
            />
          ))}
        </div>
      )}
      {items.length > limit && (
        <div className={css.ShowMore}>
          <KitButton
            fill="None"
            onClick={() => setLimit(limit + PAGE_SIZE)}
          >
            <Text as="span" size="B300">{t('featureUi.savedMessages.showMore')}</Text>
          </KitButton>
        </div>
      )}
    </>
  );
}
