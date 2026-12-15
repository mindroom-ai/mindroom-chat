import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { SectionLabel } from '../../ui/kit/PropertyList.css';
import {
  Chevron as DisclosureChevron,
  HeaderHoverBackground,
} from '../../ui/styles/MessageDisclosure.css';

export const Panel = style({ inlineSize: 'min(25rem, calc(100vi - 2rem))' });
const stack = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)' } as const;
export const Body = style({ ...stack, gap: config.space.S300, padding: config.space.S300 });
export const Group = style({ ...stack, gap: config.space.S100 });
export const Entry = style({
  border: `1px solid ${color.Surface.ContainerLine}`,
  borderRadius: config.radii.R300,
  padding: config.space.S200,
  ...stack,
  gap: config.space.S100,
});
export const TitleButton = style({
  minInlineSize: 0,
  flex: 1,
  selectors: { '&&': { justifyContent: 'start', paddingInline: config.space.S100 } },
});
export const Reasons = style({ display: 'flex', flexWrap: 'wrap', gap: config.space.S100 });
export const JumpWithPreview = style({
  inlineSize: '100%',
  minInlineSize: 0,
  gridTemplateColumns: 'minmax(0, max-content) minmax(0, 1fr)',
  selectors: { '&&': { display: 'grid', textAlign: 'start' } },
});
export const JumpLabel = style({ whiteSpace: 'normal', overflowWrap: 'anywhere' });
export const Disclosure = style([
  SectionLabel,
  {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    minBlockSize: toRem(28),
    borderRadius: config.radii.R300,
    paddingInlineEnd: config.space.S100,
    listStyle: 'none',
    cursor: 'pointer',
    selectors: { '&:hover': { background: HeaderHoverBackground } },
    '@media': { '(pointer: coarse)': { minBlockSize: toRem(36) } },
  },
]);
globalStyle(`${Disclosure}::-webkit-details-marker`, { display: 'none' });
export const Chevron = DisclosureChevron;
export const Options = style({
  display: 'grid',
  minBlockSize: 0,
  gridTemplateRows: 'auto minmax(0, 1fr)',
  maxBlockSize: 'min(18rem, 40dvh)',
});
export const Paste = style({ marginBlockStart: config.space.S300 });
export const Markers = style({
  display: 'flex',
  flexWrap: 'wrap',
  gap: config.space.S100,
  marginBlock: toRem(3),
});
export const MarkerButton = style({ minInlineSize: 0, maxInlineSize: '100%' });
export const MarkerText = style({ ...stack, minInlineSize: 0, textAlign: 'start' });
export const MarkerTitle = style({ display: 'flex', gap: config.space.S100, minInlineSize: 0 });
export const Heading = style({
  padding: config.space.S200,
  paddingInlineStart: config.space.S300,
  borderBlockEnd: `1px solid ${color.Surface.ContainerLine}`,
});
