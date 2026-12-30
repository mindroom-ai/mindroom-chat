import type { ComponentProps } from 'react';
import { Icons } from 'folds';
import { useTranslation } from 'react-i18next';
import { CollapsibleMenuChoices, MenuRadioItem } from '../../ui/CollapsibleMenuChoices';
import { MenuGroup, MenuSwitchEntry } from '../../ui/MenuEntry';
import { useRoomOrders, type RoomSortMode } from './roomOrder';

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

type RoomSortInheritOption = {
  mode: RoomSortMode;
  overridden: boolean;
  onReset: () => void;
};

export type RoomSortOptions = {
  mode: RoomSortMode;
  hasSavedOrder: boolean;
  onModeChange: (mode: RoomSortMode) => void;
  inherit?: RoomSortInheritOption;
};

type RoomSortMenuContentProps = RoomSortOptions & { onClose: () => void };

function RoomSortChoices({
  mode,
  hasSavedOrder,
  onModeChange,
  onClose,
  inherit,
}: RoomSortMenuContentProps) {
  const { t } = useTranslation();
  return (
    <>
      {inherit && (
        <MenuRadioItem
          label={t('featureUi.roomOrder.matchSpace', { mode: t(SHORT_MODE_KEYS[inherit.mode]) })}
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
}

/** The standalone Home Rooms sort menu. */
export function RoomSortMenuContent(props: Omit<RoomSortMenuContentProps, 'inherit'>) {
  const { t } = useTranslation();
  return (
    <MenuGroup label={t('featureUi.roomOrder.sortHeading')}>
      <RoomSortChoices {...props} />
    </MenuGroup>
  );
}

/** Inline sort choices for a space, including the effective setting when folded. */
export function RoomSortDisclosure({
  icon,
  expanded,
  onExpandedChange,
  ...choices
}: RoomSortMenuContentProps &
  Pick<ComponentProps<typeof CollapsibleMenuChoices>, 'icon' | 'expanded' | 'onExpandedChange'>) {
  const { t } = useTranslation();
  const { mode, inherit } = choices;
  const value =
    inherit && !inherit.overridden
      ? t('featureUi.roomOrder.matchSpace', { mode: t(SHORT_MODE_KEYS[inherit.mode]) })
      : t(SHORT_MODE_KEYS[mode]);
  return (
    <CollapsibleMenuChoices
      icon={icon}
      expanded={expanded}
      onExpandedChange={onExpandedChange}
      label={t('featureUi.roomOrder.sortHeading')}
      value={value}
    >
      <RoomSortChoices {...choices} />
    </CollapsibleMenuChoices>
  );
}

export function ActivityTimesMenuEntry() {
  const { t } = useTranslation();
  const { showTimes, setShowTimes } = useRoomOrders();
  return (
    <MenuSwitchEntry
      label={t('featureUi.roomOrder.showActivityTimes')}
      icon={Icons.Clock}
      checked={showTimes}
      onToggle={() => setShowTimes(!showTimes)}
    />
  );
}
