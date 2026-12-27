import { useId, useState, type ReactNode } from 'react';
import { Box, Icon, Icons, Text, config, toRem } from 'folds';
import { MenuItem } from './glass/GlassPrimitives';

// Both columns can wrap in longer translations without clipping or widening the menu.
const rowStyle = { height: 'auto', minHeight: toRem(32), paddingBlock: config.space.S100 } as const;
const wrap = { minWidth: 0, whiteSpace: 'normal', overflowWrap: 'anywhere' } as const;
const labelStyle = { ...wrap, flex: '1 1 0', textAlign: 'start' } as const;
const valueStyle = { ...wrap, maxWidth: '50%', textAlign: 'end' } as const;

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

/** An inline disclosure for a radio preference and its current value. */
export function CollapsibleMenuChoices({
  label,
  value,
  children,
}: {
  label: string;
  value: string;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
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
          {label}
        </Text>
        <Text id={valueId} as="span" size="T200" priority="300" style={valueStyle}>
          {value}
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
          {children}
        </Box>
      )}
    </>
  );
}
