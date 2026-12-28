import { useTranslation } from 'react-i18next';
import { CollapsibleMenuChoices, MenuRadioItem } from '../../ui/CollapsibleMenuChoices';
import { MenuGroup, MenuSwitchEntry } from '../../ui/MenuEntry';
import type { RoomSortMode } from './roomOrder';

const SORT_MODES = [
  { id: 'recent', labelKey: 'featureUi.roomOrder.recentActivity' },
  { id: 'name', labelKey: 'featureUi.roomOrder.aToZ' },
  { id: 'manual', labelKey: 'featureUi.roomOrder.customOrder' },
] as const;

const SHORT_MODE_KEYS = {
  recent: 'featureUi.roomOrder.shortRecent',
  name: 'featureUi.roomOrder.shortName',
  manual: 'featureUi.roomOrder.shortManual',
} as const;

export type RoomSortInheritOption = {
  mode: RoomSortMode;
  overridden: boolean;
  onReset: () => void;
};

type RoomSortMenuContentProps = {
  mode: RoomSortMode;
  showTimes?: boolean;
  hasSavedOrder: boolean;
  onModeChange: (mode: RoomSortMode) => void;
  onShowTimesChange?: (show: boolean) => void;
  onClose: () => void;
  inherit?: RoomSortInheritOption;
  collapsible?: boolean;
};

/** Shared room sort choices with an optional global activity-times toggle. */
export function RoomSortMenuContent({
  mode,
  showTimes = false,
  hasSavedOrder,
  onModeChange,
  onShowTimesChange,
  onClose,
  inherit,
  collapsible = true,
}: RoomSortMenuContentProps) {
  const { t } = useTranslation();
  const matchSpace =
    inherit && t('featureUi.roomOrder.matchSpace', { mode: t(SHORT_MODE_KEYS[inherit.mode]) });
  const sortHeading = t('featureUi.roomOrder.sortHeading');
  const choices = (
    <>
      {inherit && matchSpace && (
        <MenuRadioItem
          label={matchSpace}
          checked={!inherit.overridden}
          onSelect={() => {
            inherit.onReset();
            onClose();
          }}
        />
      )}
      {SORT_MODES.map((item) => (
        <MenuRadioItem
          key={item.id}
          label={t(item.labelKey)}
          checked={(!inherit || inherit.overridden) && mode === item.id}
          detail={
            item.id === 'manual' && hasSavedOrder && mode !== 'manual'
              ? t('featureUi.roomOrder.saved')
              : undefined
          }
          onSelect={() => {
            onModeChange(item.id);
            onClose();
          }}
        />
      ))}
    </>
  );
  const activityToggle = onShowTimesChange && (
    <MenuSwitchEntry
      label={t('featureUi.roomOrder.showActivityTimes')}
      checked={showTimes}
      onToggle={() => onShowTimesChange(!showTimes)}
    />
  );
  if (!collapsible) {
    return (
      <MenuGroup label={sortHeading}>
        {choices}
        {activityToggle}
      </MenuGroup>
    );
  }

  return (
    <MenuGroup>
      <CollapsibleMenuChoices
        label={sortHeading}
        value={inherit && !inherit.overridden && matchSpace ? matchSpace : t(SHORT_MODE_KEYS[mode])}
      >
        {choices}
      </CollapsibleMenuChoices>
      {activityToggle}
    </MenuGroup>
  );
}
