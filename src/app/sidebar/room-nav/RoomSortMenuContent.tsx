import { useId, useState } from 'react';
import { Box, Icon, Icons, Text, config, toRem } from 'folds';
import { useTranslation } from 'react-i18next';
import { MenuItem } from '../../ui/glass/GlassPrimitives';
import { MenuGroup, MenuSwitchEntry } from '../../ui/MenuEntry';
import type { RoomSortMode } from './roomOrder';

// Both columns can wrap in longer translations without clipping or widening the menu.
const rowStyle = { height: 'auto', minHeight: toRem(32), paddingBlock: config.space.S100 } as const;
const wrap = { minWidth: 0, whiteSpace: 'normal', overflowWrap: 'anywhere' } as const;
const labelStyle = { ...wrap, flex: '1 1 0', textAlign: 'start' } as const;
const valueStyle = { ...wrap, maxWidth: '50%', textAlign: 'end' } as const;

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
      style={rowStyle}
      fill={checked ? 'Soft' : 'None'}
      after={checked ? <Icon size="50" src={Icons.Check} aria-hidden="true" /> : undefined}
      onClick={onSelect}
    >
      <Text as="span" size="T300" style={labelStyle}>
        {label}
      </Text>
      {detail && (
        <Text as="span" size="T200" priority="300" style={valueStyle}>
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
  const [expanded, setExpanded] = useState(false);
  const choicesId = useId();
  const labelId = `${choicesId}-label`;
  const valueId = `${choicesId}-value`;
  const matchSpace =
    inherit && t('featureUi.roomOrder.matchSpace', { mode: t(SHORT_MODE_KEYS[inherit.mode]) });
  const sortHeading = t('featureUi.roomOrder.sortHeading');
  const choices = (
    <>
      {inherit && matchSpace && (
        <SortRadioItem
          label={matchSpace}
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
      <MenuItem
        type="button"
        size="300"
        radii="300"
        variant="Surface"
        style={rowStyle}
        aria-labelledby={`${labelId} ${valueId}`}
        aria-expanded={expanded}
        aria-controls={expanded ? choicesId : undefined}
        after={
          <Icon
            size="50"
            src={expanded ? Icons.ChevronTop : Icons.ChevronBottom}
            aria-hidden="true"
          />
        }
        onClick={() => setExpanded((open) => !open)}
      >
        <Text id={labelId} as="span" size="T300" style={labelStyle}>
          {sortHeading}
        </Text>
        <Text id={valueId} as="span" size="T200" priority="300" style={valueStyle}>
          {inherit && !inherit.overridden ? matchSpace : t(SHORT_MODE_KEYS[mode])}
        </Text>
      </MenuItem>
      {expanded && (
        <Box
          id={choicesId}
          role="group"
          aria-labelledby={labelId}
          direction="Column"
          gap="100"
          style={{ paddingInlineStart: config.space.S200 }}
        >
          {choices}
        </Box>
      )}
      {activityToggle}
    </MenuGroup>
  );
}
