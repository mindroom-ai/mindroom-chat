import { useState } from 'react';
import { Button, Text } from 'folds';
import { savedMessageStrings } from '../../messages/saved/strings';
import { useSavedMessageItems, useToggleSaveMessage } from '../../messages/saved/useSavedMessages';
import * as css from '../ActivityList.css';
import { SavedRow } from './SavedRow';
import { savedListStrings as strings } from './strings';

const PAGE_SIZE = 25;

export function SavedList({ onNavigate }: { onNavigate?: () => void }) {
  const { items, unsupportedVersion } = useSavedMessageItems();
  const { toggleSave, error } = useToggleSaveMessage();
  const [limit, setLimit] = useState(PAGE_SIZE);
  const problem = unsupportedVersion ? 'unsupportedVersion' : error;
  return (
    <>
      {problem && (
        <div className={css.Footer} role="status">
          <Text size="T200">{savedMessageStrings[problem]}</Text>
        </div>
      )}
      {items.length === 0 ? (
        <div className={css.Empty}>
          <Text size="T300">{strings.empty}</Text>
        </div>
      ) : (
        <div role="list" aria-label={strings.tab} className={css.Rows}>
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
          <Button
            size="300"
            variant="Secondary"
            fill="None"
            onClick={() => setLimit(limit + PAGE_SIZE)}
          >
            <Text size="B300">{strings.showMore}</Text>
          </Button>
        </div>
      )}
    </>
  );
}
