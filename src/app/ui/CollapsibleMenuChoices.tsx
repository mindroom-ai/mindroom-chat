import { useId, useState, type ReactNode } from 'react';
import { Box, Icon, Icons, Text, config, toRem, type IconSrc } from 'folds';
import { MenuItem } from './glass/GlassPrimitives';
import { MenuLeadingIcon } from './MenuEntry';

// Both columns can wrap in longer translations without clipping or widening the menu.
const rowStyle = { height: 'auto', minHeight: toRem(32), paddingBlock: config.space.S100 } as const;
const wrap = { minWidth: 0, whiteSpace: 'normal', overflowWrap: 'anywhere' } as const;
const labelStyle = { ...wrap, flex: '1 1 0', textAlign: 'start' } as const;
const valueStyle = { ...wrap, maxWidth: '50%', textAlign: 'end' } as const;
// Leave room for the disclosure's heading between its leading icon and trailing chevron.
const disclosureValueStyle = { ...valueStyle, maxWidth: '40%' } as const;

export function MenuRadioItem({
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

/** An inline disclosure for menu choices, with an optional current value. */
export function CollapsibleMenuChoices({
  label,
  value,
  icon,
  directional,
  expanded: controlledExpanded,
  onExpandedChange,
  children,
}: {
  label: string;
  value?: string;
  icon?: IconSrc;
  directional?: boolean;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  children: ReactNode;
}) {
  const [localExpanded, setLocalExpanded] = useState(false);
  const expanded = controlledExpanded ?? localExpanded;
  const choicesId = useId();
  const labelId = `${choicesId}-label`;
  const valueId = `${choicesId}-value`;
  return (
    <>
      <MenuItem
        type="button"
        size="300"
        radii="300"
        variant="Surface"
        style={rowStyle}
        aria-labelledby={value ? `${labelId} ${valueId}` : labelId}
        aria-expanded={expanded}
        aria-controls={expanded ? choicesId : undefined}
        before={icon && <MenuLeadingIcon src={icon} directional={directional} />}
        after={
          <Icon
            size="50"
            src={expanded ? Icons.ChevronTop : Icons.ChevronBottom}
            aria-hidden="true"
          />
        }
        onClick={() => {
          if (controlledExpanded === undefined) setLocalExpanded(!expanded);
          onExpandedChange?.(!expanded);
        }}
      >
        <Text id={labelId} as="span" size="T300" style={labelStyle}>
          {label}
        </Text>
        {value && (
          <Text id={valueId} as="span" size="T200" priority="300" style={disclosureValueStyle}>
            {value}
          </Text>
        )}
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
          {children}
        </Box>
      )}
    </>
  );
}
