import { globalStyle } from '@vanilla-extract/css';
import { Main } from '../../ui/SettingTile.css';
import { COMPACT_SETTINGS } from '../../ui/settings/scopeLabel.css';

// Use a full text column on phones instead of squeezing it next to the picker.
globalStyle(`[data-setting-id="prefetchScope"] > ${Main}`, {
  '@media': { [COMPACT_SETTINGS]: { flexBasis: '100%' } },
});
