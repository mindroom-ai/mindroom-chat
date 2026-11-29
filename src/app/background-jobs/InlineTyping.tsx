import { useTranslation } from 'react-i18next';
import { useAppLanguageCode } from '../i18n/useAppLanguageCode';
import { TypingDots } from '../ui/TypingDots';
import * as css from './BackgroundJobsBar.css';

export function InlineTyping({ names }: { names: readonly string[] }) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const single = names.length === 1;
  const Label = single ? 'b' : 'span';
  const list = new Intl.ListFormat(language).format(
    language === 'ar' ? names.map((name) => `\u2068${name}\u2069`) : names
  );
  const message = t(
    single ? 'featureUi.room.typing.statusSingle' : 'featureUi.room.typing.statusMultiple',
    { names: list }
  );
  return (
    <span
      className={css.InlineTyping}
      data-inline-typing=""
      data-typing-count={single ? undefined : names.length}
      title={message}
    >
      <TypingDots />
      <Label
        dir={single ? 'auto' : undefined}
        className={single ? css.InlineTypingName : undefined}
        aria-hidden
      >
        {single ? names[0] : t('featureUi.room.typing.inlineCount', { count: names.length })}
      </Label>
      <span className={css.VisuallyHidden} role="status">
        {message}
      </span>
    </span>
  );
}
