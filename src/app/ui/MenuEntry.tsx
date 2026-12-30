import {
  type ComponentProps,
  type CSSProperties,
  type HTMLAttributes,
  type KeyboardEvent,
  type MouseEventHandler,
  type ReactNode,
  useId,
} from 'react';
import classNames from 'classnames';
import { Box, Icon, Text, config, type IconSrc } from 'folds';
import { MenuItem } from './glass/GlassPrimitives';
import { SwitchMark } from './kit/Switch';
import * as css from './MenuEntry.css';
import { ShortcutHint, shortcutAttributes } from '../shortcuts/ShortcutKeys';
import type { ShortcutId } from '../shortcuts/shortcuts';

type MenuEntryProps = Omit<
  ComponentProps<typeof MenuItem>,
  'size' | 'radii' | 'variant' | 'after' | 'onClick' | 'children'
> & {
  label: string;
  icon?: IconSrc;
  /** Replaces the icon with trailing content and takes precedence over `trailing`. */
  after?: ReactNode;
  /** A trailing value, status or selection indicator that keeps the leading icon. */
  trailing?: ReactNode;
  onSelect: MouseEventHandler<HTMLButtonElement>;
  critical?: boolean;
  /** The icon points along the reading direction, so right-to-left languages mirror it. */
  directional?: boolean;
  /** The keyboard shortcut for the same action, shown after the label. */
  shortcut?: ShortcutId;
  /**
   * Why the entry cannot be used here. The entry keeps its place, dimmed, says why under its
   * label, and stays reachable with the arrow keys, where a screen reader hears the reason as its
   * description; choosing it does nothing.
   */
  disabledReason?: string;
  /** One line under the label that says what the entry does; the row's description. */
  description?: string;
};

// The label takes the row's free width and aligns to the start, leaving indicators at the end.
const labelStyle = { flexGrow: 1, textAlign: 'start' } as const;
// The label over a disabled entry's reason or another entry's description, which wraps rather
// than being cut off; the row grows to hold them (css.Unavailable, css.Described), with a little
// space above and below.
const reasonColumnStyle = { minWidth: 0, textAlign: 'start', whiteSpace: 'normal' } as const;

export function MenuLeadingIcon({
  src,
  directional,
  style,
}: {
  src: IconSrc;
  directional?: boolean;
  style?: CSSProperties;
}) {
  // Match the row's 8px leading inset by adding 4px to folds' 4px gap after a leading icon.
  return (
    <Icon
      size="100"
      src={src}
      aria-hidden="true"
      data-directional={directional || undefined}
      style={{ ...style, marginInlineEnd: '0.25rem' }}
    />
  );
}

/** One menu row: leading content, label, then shortcut keys and trailing content. */
export function MenuEntry({
  label,
  icon,
  before,
  after,
  trailing,
  onSelect,
  critical,
  directional,
  shortcut,
  disabledReason,
  description,
  className,
  ...props
}: MenuEntryProps) {
  const reasonId = useId();
  // A disabled entry dims its label and icon as folds dims a disabled item; its reason stays legible.
  const dimmed = disabledReason ? { opacity: config.opacity.Disabled } : undefined;
  // Preserve the trailing icon for legacy radio rows and rows with custom leading content.
  const iconTrails = props.role === 'menuitemradio' || before != null;
  const trailingIcon =
    iconTrails && icon ? (
      <Icon
        size="100"
        src={icon}
        aria-hidden="true"
        data-directional={directional || undefined}
        style={dimmed}
      />
    ) : undefined;
  const end = after ?? trailing ?? trailingIcon;
  const keys = shortcut && <ShortcutHint id={shortcut} />;
  const note = disabledReason ?? description;
  const labelText = (
    <Text as="span" size="T300" truncate className={css.Label} style={{ ...labelStyle, ...dimmed }}>
      {label}
    </Text>
  );
  return (
    <MenuItem
      size="300"
      radii="300"
      variant={critical ? 'Critical' : 'Surface'}
      className={classNames(
        className,
        props.role === 'menuitemcheckbox' && css.SwitchTarget,
        disabledReason && css.Unavailable,
        description && css.Described
      )}
      before={
        before ??
        (icon && !iconTrails && after == null ? (
          <MenuLeadingIcon src={icon} directional={directional} style={dimmed} />
        ) : undefined)
      }
      after={
        keys && end != null ? (
          <Box as="span" alignItems="Center" gap="200">
            {keys}
            {end}
          </Box>
        ) : (
          (keys ?? end)
        )
      }
      onClick={disabledReason ? undefined : onSelect}
      {...shortcutAttributes(shortcut)}
      {...props}
      {...(disabledReason && { 'aria-disabled': true })}
      {...(note && { 'aria-describedby': reasonId })}
    >
      {note ? (
        <Box
          as="span"
          direction="Column"
          grow="Yes"
          style={{ ...reasonColumnStyle, paddingBlock: config.space.S100 }}
        >
          {labelText}
          {/* The row's description, not part of its name. */}
          <Text as="span" id={reasonId} size="T200" priority="300" aria-hidden="true">
            {note}
          </Text>
        </Box>
      ) : (
        labelText
      )}
    </MenuItem>
  );
}

type MenuSwitchEntryProps = Omit<
  HTMLAttributes<HTMLDivElement>,
  'role' | 'aria-checked' | 'tabIndex' | 'onClick' | 'children'
> & {
  label: string;
  icon?: IconSrc;
  directional?: boolean;
  checked: boolean;
  onToggle: () => void;
};

/** One toggle switch row of a menu: toggles in place without closing the menu. */
export function MenuSwitchEntry({
  label,
  icon,
  directional,
  checked,
  onToggle,
  onKeyDown,
  className,
  ...props
}: MenuSwitchEntryProps) {
  return (
    <MenuItem
      {...props}
      as="div"
      role="menuitemcheckbox"
      className={classNames(css.SwitchTarget, className)}
      aria-checked={checked}
      tabIndex={0}
      size="300"
      radii="300"
      variant="Surface"
      fill="None"
      before={icon && <MenuLeadingIcon src={icon} directional={directional} />}
      after={<SwitchMark checked={checked} />}
      onClick={onToggle}
      onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
        onKeyDown?.(event);
        if (!event.defaultPrevented && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          if (event.repeat) return;
          onToggle();
        }
      }}
    >
      <Text as="span" size="T300" truncate style={labelStyle}>
        {label}
      </Text>
    </MenuItem>
  );
}

/** A run of menu rows; a menu with several groups puts a line between them. */
export function MenuGroup({ label, children }: { label?: string; children: ReactNode }) {
  const headingId = useId();
  return (
    <Box
      direction="Column"
      gap="100"
      style={{ padding: config.space.S100 }}
      role={label ? 'group' : undefined}
      aria-labelledby={label ? headingId : undefined}
    >
      {label && (
        <Text
          id={headingId}
          as="span"
          size="O400"
          priority="300"
          style={{ paddingBlock: config.space.S100, paddingInline: config.space.S200 }}
        >
          {label}
        </Text>
      )}
      {children}
    </Box>
  );
}
