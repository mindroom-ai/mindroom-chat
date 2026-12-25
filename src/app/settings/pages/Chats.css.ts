import { globalStyle } from '@vanilla-extract/css';
import { Main } from '../../ui/SettingTile.css';

const mediaCompression = '[data-setting-id="mediaCompression"]';
const narrowPhone = '(max-width: 30rem)';

globalStyle(mediaCompression, { '@media': { [narrowPhone]: { flexWrap: 'wrap' } } });
globalStyle(`${mediaCompression} > ${Main}`, {
  '@media': { [narrowPhone]: { flexBasis: '100%' } },
});
