import { ReactNode, type Ref, useId, useLayoutEffect, useRef } from 'react';
import { Box, Text } from 'folds';
import { useSettingsTarget } from '../preferences/settingsTarget';
import { SettingScopeLabel } from './settings/SettingScopeLabel';
import { ScopeLine } from './settings/scopeLabel.css';
import * as css from './SettingTile.css';

type SettingTileProps = {
  title?: ReactNode;
  description?: ReactNode;
  /** Leading icon or avatar. */
  before?: ReactNode;
  /** Trailing control: a switch, button, or select. */
  after?: ReactNode;
  /** Let a wide trailing control move below the text instead of squeezing it. */
  wrapAfter?: boolean;
  /** Extra content under the description. */
  children?: ReactNode;
  /**
   * The tile's setting in the settings registry: search scrolls to it, and the tile says where it
   * applies (this device, the account, the room) at the end of its description line.
   */
  focusId?: string;
  /** Turn off the row label only when the containing section supplies the same scope. */
  showScope?: boolean;
};

/** A leading or trailing slot that keeps its content at natural size; empty slots vanish. */
function FixedSlot({
  children,
  className,
  ref,
}: {
  children?: ReactNode;
  className?: string;
  ref?: Ref<HTMLDivElement>;
}) {
  return children ? (
    <Box shrink="No" ref={ref} className={className}>
      {children}
    </Box>
  ) : null;
}

/** Switches and checkboxes show no text of their own; the tile's title is their name. */
const UNNAMED_TOGGLE = [
  '[role="switch"]:not([aria-label]):not([aria-labelledby])',
  'input[type="checkbox"]:not([aria-label]):not([aria-labelledby])',
].join(', ');

/**
 * Names a trailing switch after the tile's title and describes it with the description, unless
 * the caller named it already.
 */
const useNamedToggle = (titleId: string | undefined, descriptionId: string | undefined) => {
  const afterRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const toggle = afterRef.current?.querySelector?.(UNNAMED_TOGGLE);
    if (!toggle || !titleId) return;
    toggle.setAttribute('aria-labelledby', titleId);
    if (descriptionId && !toggle.hasAttribute('aria-describedby')) {
      toggle.setAttribute('aria-describedby', descriptionId);
    }
  });
  return afterRef;
};

/** One setting: title and description with an optional control beside them. */
export function SettingTile(props: SettingTileProps) {
  const {
    focusId,
    before,
    after,
    title,
    description,
    children,
    wrapAfter,
    showScope = true,
  } = props;
  const target = useSettingsTarget();
  const id = useId();
  const titleId = title ? `${id}-title` : undefined;
  const descriptionId = description ? `${id}-description` : undefined;
  const afterRef = useNamedToggle(titleId, descriptionId);
  const scopeId = showScope ? focusId : undefined;
  const descriptionLine =
    description || scopeId ? (
      <Text priority="300" size="T200" className={ScopeLine}>
        {description ? <span id={descriptionId}>{description}</span> : null}
        {scopeId && <SettingScopeLabel id={scopeId} />}
      </Text>
    ) : null;

  return (
    <Box
      data-setting-id={focusId}
      tabIndex={target && target.id === focusId ? -1 : undefined}
      className={wrapAfter ? css.WrapAfter : undefined}
      gap="300"
      alignItems="Center"
    >
      <FixedSlot>{before}</FixedSlot>
      <Box className={css.Main} gap="100" direction="Column" grow="Yes">
        {title ? (
          <Text id={titleId} size="T300">
            {title}
          </Text>
        ) : null}
        {descriptionLine}
        {children}
      </Box>
      <FixedSlot ref={afterRef} className={css.After}>
        {after}
      </FixedSlot>
    </Box>
  );
}
