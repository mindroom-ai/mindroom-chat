import { type ReactNode, type RefCallback } from 'react';
import { Box, Icon, Text, Tooltip, type Align, type IconSrc, type Position } from 'folds';
import { TooltipProvider } from './directional';
import { ShortcutLabel } from '../shortcuts/ShortcutKeys';
import type { ShortcutId } from '../shortcuts/shortcuts';

export type IconTooltipProps = {
  label: string;
  icon?: IconSrc;
  /** A second, quieter line, e.g. what pressing the button does. */
  hint?: string;
  /** The keyboard shortcut for the button's action, shown after the label. */
  shortcut?: ShortcutId;
  position?: Position;
  align?: Align;
  /** Keeps the tooltip out of sight, as under a menu the button opened. */
  hidden?: boolean;
  children: (triggerRef: RefCallback<HTMLElement | SVGElement>) => ReactNode;
};

// A name and an optional quieter hint in a tooltip. An icon-only button names
// itself in one, as the room header's buttons do; give the button the same label
// as its aria-label.
export function IconTooltip({
  label,
  icon,
  hint,
  shortcut,
  position = 'Bottom',
  align,
  hidden,
  children,
}: IconTooltipProps) {
  return (
    <TooltipProvider
      position={position}
      align={align}
      offset={4}
      style={hidden ? { display: 'none' } : undefined}
      tooltip={
        <Tooltip>
          <Box direction="Column">
            {icon ? (
              <Box alignItems="Center" gap="200">
                <Icon src={icon} size="50" />
                <ShortcutLabel label={label} id={shortcut} />
              </Box>
            ) : (
              <ShortcutLabel label={label} id={shortcut} />
            )}
            {hint && (
              <Text size="T200" priority="300">
                {hint}
              </Text>
            )}
          </Box>
        </Tooltip>
      }
    >
      {children}
    </TooltipProvider>
  );
}
