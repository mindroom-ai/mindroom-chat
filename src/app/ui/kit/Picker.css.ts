import { createVar, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { touchTarget } from '../styles/touchTarget';
import { ControlFocus, TouchControl } from './Fields.css';

export const Trigger = style([
  TouchControl,
  ControlFocus,
  {
    display: 'inline-flex',
    alignItems: 'center',
    gap: toRem(6),
    minInlineSize: 0,
    border: '1px solid transparent',
    backgroundColor: 'transparent',
    color: 'inherit',
    textAlign: 'start',
    selectors: {
      '&&': {
        borderRadius: toRem(9),
        paddingInline: toRem(9),
        font: 'inherit',
        fontSize: toRem(13),
        transition: 'background-color 120ms ease, box-shadow 120ms ease',
      },
      '&:not(:disabled):is(:hover, [aria-expanded="true"])': {
        backgroundColor: color.Surface.ContainerHover,
      },
      '&:disabled': { opacity: 0.6 },
    },
    '@media': {
      '(prefers-reduced-motion: reduce)': { selectors: { '&&': { transition: 'none' } } },
    },
  },
]);
export const FieldTrigger = style({ inlineSize: '100%', justifyContent: 'space-between' });
export const Small = style({ minBlockSize: toRem(28) });
export const Medium = style({ minBlockSize: toRem(32) });
export const Label = style({ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' });
export const PICKER_TRIGGER_WIDTH = '--picker-trigger-width';
export const Menu = style({
  inlineSize: `min(max(12rem, var(${PICKER_TRIGGER_WIDTH}, 0px)), calc(100vi - 2rem))`,
  padding: config.space.S100,
  selectors: { '&:focus': { outline: 'none' } },
});
export const DialogPanel = style({
  inlineSize: 'auto',
  maxInlineSize: 'min(26rem, calc(100vi - 2rem))',
  padding: 0,
});
const fadeStart = createVar();
const fadeEnd = createVar();
const rowMask = `linear-gradient(to bottom, transparent, #000 ${fadeStart}, #000 calc(100% - ${fadeEnd}), transparent)`;
export const Rows = style({
  display: 'grid',
  gap: toRem(2),
  vars: { [fadeStart]: '0px', [fadeEnd]: '0px' },
  selectors: {
    '&[data-more-start]': { vars: { [fadeStart]: '0.625rem' } },
    '&[data-more-end]': { vars: { [fadeEnd]: '0.625rem' } },
    '&:is([data-more-start], [data-more-end])': {
      maskImage: rowMask,
      WebkitMaskImage: rowMask,
      scrollPaddingBlock: '0.625rem',
    },
  },
});
export const Option = style([
  TouchControl,
  {
    minInlineSize: 0,
    minBlockSize: toRem(32),
    textAlign: 'start',
    selectors: {
      // Folds sets a fixed height; wrapped labels and details need to grow the row.
      '&&': { blockSize: 'auto', paddingBlock: config.space.S100 },
    },
  },
]);
export const OptionText = style({
  display: 'grid',
  flex: 1,
  minInlineSize: 0,
  overflowWrap: 'anywhere',
});
export const Search = style({ padding: config.space.S100 });
export const TokenList = style({
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: config.space.S100,
  // Keep the expanded touch areas apart, including when the pills wrap.
  '@media': { '(pointer: coarse)': { gap: '20px 8px' } },
});
export const Token = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: toRem(4),
  borderRadius: config.radii.Pill,
  paddingInlineStart: toRem(10),
  paddingInlineEnd: toRem(4),
  minBlockSize: toRem(25),
  maxInlineSize: '100%',
  fontSize: toRem(12),
  fontWeight: config.fontWeight.W500,
  backgroundColor: `color-mix(in srgb, ${color.Primary.Container} 78%, transparent)`,
  border: `1px solid color-mix(in srgb, ${color.Primary.ContainerLine} 70%, transparent)`,
  color: color.Primary.OnContainer,
});
const tokenTouchTarget = touchTarget('4px', '', { blockReach: '10px' });
export const TokenRemove = style([
  ControlFocus,
  tokenTouchTarget,
  {
    display: 'inline-grid',
    placeItems: 'center',
    flexShrink: 0,
    inlineSize: toRem(18),
    blockSize: toRem(18),
    borderRadius: config.radii.Pill,
    padding: 0,
    border: 0,
    background: 'transparent',
    color: 'inherit',
    cursor: 'pointer',
    selectors: {
      '&:hover': {
        backgroundColor: `color-mix(in srgb, ${color.Primary.OnContainer} 10%, transparent)`,
      },
    },
  },
]);
export const AddToken = style([
  ControlFocus,
  tokenTouchTarget,
  {
    minBlockSize: toRem(25),
    paddingInline: toRem(10),
    fontFamily: 'inherit',
    fontSize: toRem(12),
    fontWeight: config.fontWeight.W500,
    borderRadius: config.radii.Pill,
    border: `1px dashed color-mix(in srgb, ${color.Surface.ContainerLine} 95%, transparent)`,
    backgroundColor: 'transparent',
    color: `color-mix(in srgb, ${color.Surface.OnContainer} 68%, transparent)`,
    cursor: 'pointer',
    selectors: {
      '&:not(:disabled):is(:hover, [aria-expanded="true"])': {
        backgroundColor: color.Surface.ContainerHover,
        color: color.Surface.OnContainer,
      },
      '&:disabled': { opacity: 0.6, cursor: 'not-allowed' },
    },
  },
]);
export const Initials = style({
  display: 'inline-grid',
  placeItems: 'center',
  flexShrink: 0,
  inlineSize: toRem(20),
  blockSize: toRem(20),
  borderRadius: config.radii.Pill,
  fontSize: toRem(10),
  fontWeight: config.fontWeight.W600,
  background: color.Primary.Container,
  color: color.Primary.OnContainer,
  border: `1px solid color-mix(in srgb, ${color.Primary.ContainerLine} 60%, transparent)`,
});
