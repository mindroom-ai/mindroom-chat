import { Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { MenuItem } from '../../ui/glass/GlassPrimitives';
import { MenuGroup, MenuSwitchEntry } from '../../ui/MenuEntry';
import type { RoomSortMode } from './roomOrder';

const labelStyle = { flexGrow: 1, textAlign: 'start' } as const;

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

function SortRadioItem({
  label,
  checked,
  detail,
  onSelect,
}: {
  label: string;
  checked: boolean;
  detail?: string;
  onSelect: () => void;
}) {
  return (
    <MenuItem
      role="menuitemradio"
      aria-checked={checked}
      size="300"
      radii="300"
      variant="Surface"
      fill={checked ? 'Soft' : 'None'}
      after={checked ? <Icon size="50" src={Icons.Check} /> : undefined}
      onClick={onSelect}
    >
      <Text as="span" size="T300" truncate style={labelStyle}>
        {label}
      </Text>
      {detail && (
        <Text as="span" size="T200" priority="300" style={{ flexShrink: 0 }}>
          {detail}
        </Text>
      )}
    </MenuItem>
  );
}

export type RoomSortInheritOption = {
  mode: RoomSortMode;
  overridden: boolean;
  onReset: () => void;
};

type RoomSortMenuContentProps = {
  mode: RoomSortMode;
  showTimes: boolean;
  hasSavedOrder: boolean;
  onModeChange: (mode: RoomSortMode) => void;
  onShowTimesChange: (show: boolean) => void;
  onClose: () => void;
  inherit?: RoomSortInheritOption;
};

/** Shared sort choices and display toggle for the Home, Space and sub-space options menus. */
export function RoomSortMenuContent({
  mode,
  showTimes,
  hasSavedOrder,
  onModeChange,
  onShowTimesChange,
  onClose,
  inherit,
}: RoomSortMenuContentProps) {
  const { t } = useTranslation();
  return (
    <MenuGroup label={t('featureUi.roomOrder.sortHeading')}>
      {inherit && (
        <SortRadioItem
          label={t('featureUi.roomOrder.matchSpace', { mode: t(SHORT_MODE_KEYS[inherit.mode]) })}
          checked={!inherit.overridden}
          onSelect={() => {
            inherit.onReset();
            onClose();
          }}
        />
      )}
      {SORT_MODES.map((item) => (
        <SortRadioItem
          key={item.id}
          label={t(item.labelKey)}
          checked={inherit ? inherit.overridden && mode === item.id : mode === item.id}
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
      <MenuSwitchEntry
        label={t('featureUi.roomOrder.showActivityTimes')}
        checked={showTimes}
        onToggle={() => onShowTimesChange(!showTimes)}
      />
    </MenuGroup>
  );
}
