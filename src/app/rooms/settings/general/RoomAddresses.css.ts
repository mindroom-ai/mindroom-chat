import { createContainer, style } from '@vanilla-extract/css';
import { config } from 'folds';

const aliasForm = createContainer();
const narrow = `${aliasForm} (max-width: 24rem)`;
export const AliasForm = style({
  containerName: aliasForm,
  containerType: 'inline-size',
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) auto',
  alignItems: 'center',
  gap: config.space.S200,
});
export const InlineSuffix = style({
  flexShrink: 0,
  maxInlineSize: '50%',
  overflowWrap: 'anywhere',
  '@container': { [narrow]: { display: 'none' } },
});
export const SuffixHint = style({
  display: 'none',
  gridColumn: '1 / -1',
  overflowWrap: 'anywhere',
  '@container': { [narrow]: { display: 'block' } },
});
