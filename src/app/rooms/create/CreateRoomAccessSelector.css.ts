import { globalStyle, style } from '@vanilla-extract/css';
import { config } from 'folds';

// The kit button supplies focus and the neutral/Primary surfaces; the content is a wrapping row.
export const Option = style({
  selectors: {
    '&&': {
      justifyContent: 'flex-start',
      gap: config.space.S300,
      padding: `${config.space.S300} ${config.space.S400}`,
      borderRadius: config.radii.R400,
      textAlign: 'start',
      whiteSpace: 'normal',
      lineHeight: 1.4,
    },
  },
});
globalStyle(`${Option} > svg`, { flexShrink: 0 });
