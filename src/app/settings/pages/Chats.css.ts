import { globalStyle } from '@vanilla-extract/css';
import { Main } from '../../ui/SettingTile.css';

const narrowPhone = '(max-width: 30rem)';

for (const id of ['mediaCompression', 'voiceInputButtons']) {
  const tile = `[data-setting-id="${id}"]`;
  globalStyle(tile, { '@media': { [narrowPhone]: { flexWrap: 'wrap' } } });
  globalStyle(`${tile} > ${Main}`, { '@media': { [narrowPhone]: { flexBasis: '100%' } } });
}
