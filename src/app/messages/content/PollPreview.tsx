import { useTranslation } from 'react-i18next';
import { parsePollStartContent } from '../../event-store/polls/pollProtocol';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import * as css from './PollCard.css';

/** A poll's question and options, without subscribing to or fetching votes. */
export function PollPreview({ content }: { content: Record<string, unknown> }) {
  const { t } = useTranslation();
  const poll = parsePollStartContent(content);
  return (
    <section className={css.Card} aria-label={t('featureUi.polls.poll')}>
      {poll ? (
        <>
          <h3 className={css.Question} {...ownDirectionLine}>
            {revealDirectionControls(poll.question)}
          </h3>
          <ul>
            {poll.answers.map(({ id, text }) => (
              <li key={id} {...ownDirectionLine}>
                {revealDirectionControls(text)}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className={css.Warning}>{t('featureUi.polls.unavailable')}</p>
      )}
    </section>
  );
}
