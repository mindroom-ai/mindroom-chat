import { createVar, style } from '@vanilla-extract/css';

const fadeStart = createVar();
const fadeEnd = createVar();
const reach = '0.625rem';
const mask = `linear-gradient(to bottom, transparent, #000 ${fadeStart}, #000 calc(100% - ${fadeEnd}), transparent)`;

export const VerticalScrollFade = style({
  vars: { [fadeStart]: '0px', [fadeEnd]: '0px' },
  selectors: {
    '&[data-more-start]': { vars: { [fadeStart]: reach } },
    '&[data-more-end]': { vars: { [fadeEnd]: reach } },
    '&:is([data-more-start], [data-more-end])': {
      maskImage: mask,
      WebkitMaskImage: mask,
      scrollPaddingBlock: reach,
    },
  },
});
