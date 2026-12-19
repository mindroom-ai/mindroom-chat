import { globalStyle, style } from '@vanilla-extract/css';
import { DARK_THEMES } from '../../preferences/themeNames';
import { ButtonFace } from '../../ui/kit/Button.css';

const coarse = '(pointer: coarse)';

/** The sign-in screen uses a taller control than a compact toolbar action. */
export const ProviderControl = style({
  maxInlineSize: '100%',
  selectors: { '&&': { minBlockSize: '2.75rem', paddingInline: '1rem' } },
  '@media': {
    [coarse]: { selectors: { '&&&&&': { minBlockSize: 'max(44px, 2.75rem)' } } },
  },
});
globalStyle(`button.${ProviderControl} > .${ButtonFace}`, {
  '@media': { [coarse]: { minBlockSize: '2.5rem', paddingInline: '1rem' } },
});

/** A provider's mark in front of its button label, sized to the label's line. */
export const ProviderMark = style({
  display: 'block',
  flexShrink: 0,
  inlineSize: '1.125rem',
  blockSize: '1.125rem',
  objectFit: 'contain',
});

/** GitHub ships its mark in near-black; on a dark theme it is drawn light so it stays visible. */
export const GitHubMark = style({
  selectors: {
    [`${DARK_THEMES} &`]: { filter: 'invert(1)' },
  },
});

const appleFill = { backgroundColor: '#000000', borderColor: '#000000', boxShadow: 'none' };
const appleHover = { backgroundColor: '#1D1D1F' };
const appleActive = { backgroundColor: '#333336' };

/** Sign in with Apple keeps its black paint and white mark in every theme. */
export const AppleButton = style({
  selectors: {
    '&&': { ...appleFill, color: '#FFFFFF' },
    '&&&:hover, &&&:focus-visible': appleHover,
    '&&&:active, &&&[aria-pressed=true]': appleActive,
  },
});

// On the native coarse button only the face paints, and forced colors still own that face.
const coarseApple = `${coarse} and (forced-colors: none)`;
const faceOf = (states: string) => `button.${AppleButton}${states} > .${ButtonFace}`;
globalStyle(faceOf(''), { '@media': { [coarseApple]: appleFill } });
globalStyle(faceOf(':is(:hover, :focus-visible)'), { '@media': { [coarseApple]: appleHover } });
globalStyle(faceOf(':is(:active, [aria-pressed=true])'), {
  '@media': { [coarseApple]: appleActive },
});
