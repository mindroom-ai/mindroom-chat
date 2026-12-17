import { Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { useAppLanguageCode } from '../../i18n/useAppLanguageCode';
import type { PasteMarker } from '../../matrix/protocol/pasteAttachmentMarker';
import * as css from './HtmlBlocks.css';

export function PasteMarkerBadge({ marker }: { marker: PasteMarker }) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const chars = new Intl.NumberFormat(language, {
    notation: 'compact',
    maximumFractionDigits: 1,
  }).format(marker.chars);
  return (
    <span className={css.PasteMarkerBadge} data-mindroom-paste-badge contentEditable={false}>
      <Text as="span" size="T200" truncate>
        {t('mindroomUi.messages.mindroomHtmlBlocks.pastedText')}
        {' · '}
        {t('mindroomUi.messages.pasteInline.chars', { formattedCount: chars })}
      </Text>
    </span>
  );
}
