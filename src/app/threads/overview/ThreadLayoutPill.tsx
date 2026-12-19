import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { IconList } from '@tabler/icons-react';
import { Icon, Text, Tooltip } from 'folds';
import { TooltipProvider } from '../../ui/directional';
import { iconSizeStyle } from '../../ui/iconSize';
import type { CompactThreadLayout } from './compactRoomSections';
import { ColumnsThreadsIcon } from './ColumnsThreadsIcon';
import { GroupThreadsIcon } from './GroupThreadsIcon';
import { useFilterIconGesture } from './useFilterIconGesture';
import { useSlidingPill } from './useSlidingPill';
import { ButtonFace } from './RoomThreadOverview.css';
import * as css from './ThreadLayoutPill.css';

function LayoutOption({
  id,
  label,
  icon,
  pressed,
  onSelect,
  navigate,
}: {
  id: CompactThreadLayout;
  label: string;
  icon: ReactNode;
  pressed: boolean;
  onSelect: (layout: CompactThreadLayout) => void;
  navigate: (event: KeyboardEvent<HTMLButtonElement>) => void;
}) {
  const { bind } = useFilterIconGesture({ clickVariant: pressed ? '' : 'select' });
  return (
    <TooltipProvider
      position="Bottom"
      align="Center"
      tooltip={
        <Tooltip>
          <Text size="T200">{label}</Text>
        </Tooltip>
      }
    >
      {(ref) => (
        // eslint-disable-next-line mindroom/no-raw-button -- Layout modes share one animated segmented pill with allocated hit slots.
        <button
          {...bind(() => onSelect(id), ref)}
          type="button"
          className={css.Option}
          aria-label={label}
          aria-pressed={pressed}
          data-layout-option={id}
          onKeyDown={navigate}
        >
          <span className={ButtonFace}>
            <span className={css.Glyph} aria-hidden="true">
              {icon}
            </span>
            <Text as="span" size="T200" className={css.Label}>
              {label}
            </Text>
          </span>
        </button>
      )}
    </TooltipProvider>
  );
}

export function ThreadLayoutPill({
  layout,
  showColumns,
  onSelect,
}: {
  layout: CompactThreadLayout;
  showColumns: boolean;
  onSelect: (layout: CompactThreadLayout) => void;
}) {
  const { t } = useTranslation();
  const group = useRef<HTMLDivElement>(null);
  const pill = useRef<HTMLSpanElement>(null);
  useSlidingPill(group, pill, layout);
  const options = [
    {
      id: 'list',
      label: t('threadFilter.list'),
      icon: <IconList style={iconSizeStyle(14)} stroke={1.8} data-icon-motion="list" />,
    },
    {
      id: 'group',
      label: t('threadNav.group'),
      icon: (
        <Icon
          size="Inherit"
          src={GroupThreadsIcon}
          style={iconSizeStyle(14)}
          data-icon-motion="group"
        />
      ),
    },
    ...(showColumns
      ? [
          {
            id: 'columns' as const,
            label: t('threadNav.columns'),
            icon: (
              <Icon
                size="Inherit"
                src={ColumnsThreadsIcon}
                style={iconSizeStyle(14)}
                data-icon-motion="columns"
              />
            ),
          },
        ]
      : []),
  ] as const;

  const navigate = (event: KeyboardEvent<HTMLButtonElement>) => {
    const buttons = [...(group.current?.querySelectorAll('button') ?? [])];
    const at = buttons.indexOf(event.currentTarget);
    if (at < 0) return;
    const rtl = getComputedStyle(event.currentTarget).direction === 'rtl';
    const step =
      event.key === 'ArrowRight' ? (rtl ? -1 : 1) : event.key === 'ArrowLeft' ? (rtl ? 1 : -1) : 0;
    const next =
      event.key === 'Home'
        ? buttons[0]
        : event.key === 'End'
          ? buttons.at(-1)
          : step === 0
            ? undefined
            : buttons[(at + step + buttons.length) % buttons.length];
    if (next) {
      event.preventDefault();
      next.focus();
    }
  };

  return (
    <div ref={group} className={css.Track} role="group" aria-label={t('threadFilter.layout')}>
      <span ref={pill} className={css.Pill} aria-hidden="true" />
      {options.map(({ id, label, icon }) => (
        <LayoutOption
          key={id}
          id={id}
          label={label}
          icon={icon}
          pressed={layout === id}
          onSelect={onSelect}
          navigate={navigate}
        />
      ))}
    </div>
  );
}
