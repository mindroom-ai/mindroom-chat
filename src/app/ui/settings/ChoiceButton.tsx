import { MouseEvent, useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import { Box, Button, Icon, Icons, Text, config, type RectCords } from 'folds';
import { PopOut } from '../directional';
import { Menu, MenuItem } from '../glass/GlassPrimitives';
import { stopPropagation } from '../../lib/keyboard';

export type Choice<V> = {
  value: V;
  label: string;
  /** Set on the menu row, for example `lang` on a language name. */
  lang?: string;
};

type ChoiceButtonProps<V> = {
  /**
   * What the button sets, as its accessible description; its name is the current choice it
   * shows, so it reads as "English, App Language".
   */
  label: string;
  value: V;
  choices: ReadonlyArray<Choice<V>>;
  onChoose: (value: V) => void;
  disabled?: boolean;
  className?: string;
};

/** Arrow keys move through the rows; Escape, Tab out or a click elsewhere dismiss the menu. */
const menuTrap = (dismiss: () => void) => ({
  onDeactivate: dismiss,
  escapeDeactivates: stopPropagation,
  clickOutsideDeactivates: true,
  initialFocus: false as const,
});

/**
 * A soft button that shows the current choice and opens a menu of the others; the settings
 * pages use it wherever the reference shows a picker (language, theme, layout).
 */
export function ChoiceButton<V extends string | number>({
  label,
  value,
  choices,
  onChoose,
  disabled,
  className,
}: ChoiceButtonProps<V>) {
  const [anchor, setAnchor] = useState<RectCords>();
  const close = () => setAnchor(undefined);
  // A choice that may no longer be made (the right to edit went) takes its open menu with it.
  if (disabled && anchor) close();
  const current = choices.find((choice) => choice.value === value);

  const toggle = (event: MouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    setAnchor((open) => (open ? undefined : rect));
  };

  const rows = choices.map((choice) => (
    <MenuItem
      key={String(choice.value)}
      size="300"
      radii="300"
      variant="Surface"
      role="menuitemradio"
      aria-checked={choice.value === value}
      onClick={() => {
        onChoose(choice.value);
        close();
      }}
    >
      <Text size="T300" lang={choice.lang}>
        {choice.label}
      </Text>
    </MenuItem>
  ));

  // The rows scroll inside the menu's rim, which stays put around them.
  const menu = (
    <FocusTrap focusTrapOptions={menuTrap(close)}>
      <Menu style={{ display: 'flex', flexDirection: 'column', maxHeight: '50vh' }}>
        <div style={{ minHeight: 0, overflowY: 'auto' }}>
          <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
            {rows}
          </Box>
        </div>
      </Menu>
    </FocusTrap>
  );

  return (
    <>
      <Button
        className={className}
        aria-description={label}
        aria-haspopup="menu"
        aria-expanded={anchor !== undefined}
        disabled={disabled}
        onClick={toggle}
        variant="Secondary"
        fill="Soft"
        outlined
        size="300"
        radii="300"
        after={<Icon size="100" src={Icons.ChevronBottom} />}
      >
        <Text size="T300" lang={current?.lang} truncate>
          {current?.label ?? String(value)}
        </Text>
      </Button>
      <PopOut anchor={anchor} position="Bottom" align="End" offset={5} content={menu} />
    </>
  );
}
