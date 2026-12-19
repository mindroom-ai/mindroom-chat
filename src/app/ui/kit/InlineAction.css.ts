import { style } from '@vanilla-extract/css';
import { ControlFocus } from './Fields.css';

export const InlineLink = style([
  ControlFocus,
  {
    minInlineSize: 0,
    maxInlineSize: '100%',
    padding: 0,
    border: 0,
    background: 'none',
    color: 'inherit',
    font: 'inherit',
    textAlign: 'start',
    whiteSpace: 'normal',
    overflowWrap: 'anywhere',
    selectors: {
      '&:enabled': { cursor: 'pointer' },
      '&:hover:enabled, &:focus-visible': { textDecoration: 'underline' },
    },
  },
]);
