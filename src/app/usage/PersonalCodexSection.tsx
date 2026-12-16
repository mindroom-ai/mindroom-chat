import { useId } from 'react';
import { IconRefresh } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import { useAppLanguageCode } from '../i18n/useAppLanguageCode';
import { dateTimeFormat } from '../lib/time';
import { Select, type SelectOption } from '../ui/kit/Select';
import { ProviderModelIcon } from '../ui/ProviderModelIcon';
import { formatWholePercent, QuotaBar, shortWindowTag } from './QuotaBar';
import {
  quotaExpired,
  quotaProjection,
  type PersonalCodexAccount,
  type PersonalCodexUsage,
} from './personalCodexUsage';
import { formatCompactTokens, formatUsd } from './usageCalendar';
import { useMinuteClock } from './useMinuteClock';
import * as css from './UsagePage.css';

const codex = 'mindroomUi.personalCodex';
const utc = (language: string) =>
  dateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });

function Amounts({
  tokens,
  usd,
  total,
}: {
  tokens: number | null;
  usd: number | null;
  total?: boolean;
}) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const missing = t(`${codex}.notReported`);
  const tokenText =
    tokens === null
      ? missing
      : t(total ? 'mindroomUi.usage.tokens7d' : 'mindroomUi.usage.tokensShortUnit', {
          tokens: formatCompactTokens(tokens, language),
        });
  const cost = usd === null ? missing : formatUsd(usd, language);
  return (
    <span className={css.PersonalAmounts}>
      <span>{tokenText}</span>
      <strong>{t(`${codex}.apiEstimate`, { cost })}</strong>
    </span>
  );
}

function Details({ account }: { account: PersonalCodexAccount }) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const day = dateTimeFormat(language, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const time = utc(language);
  const groups = [
    [t(`${codex}.daily`), account.by_day, true],
    [t('mindroomUi.usage.tabModels'), account.by_model],
    [t('mindroomUi.usage.tabAgents'), account.by_agent],
  ] as const;
  if (!groups.some(([, rows]) => rows.length) && !account.history.length) return null;
  const windowNames = new Map(
    account.windows.map((window) => [window.id, shortWindowTag(window, language)])
  );
  const resetLabel = (id: string) =>
    windowNames.get(id) ??
    t(id === 'five_hour' || id === 'primary' ? `${codex}.primary` : `${codex}.secondary`);
  return (
    <details className={css.ChipFooter}>
      <summary className={css.PersonalDisclosure}>{t(`${codex}.details`)}</summary>
      <div className={css.PersonalDetails}>
        {groups
          .filter(([, rows]) => rows.length)
          .map(([title, rows, daily]) => (
            <div key={title}>
              <h4 className={css.SectionHeading}>{title}</h4>
              <ul className={css.PersonalList}>
                {rows.map(({ label, tokens, api_equivalent_usd: usd, incomplete }, i) => (
                  <li className={css.PersonalLine} key={`${label}:${i}`}>
                    <span>
                      {label === null ? (
                        t('mindroomUi.usage.unattributed')
                      ) : daily ? (
                        day.format(Date.parse(label))
                      ) : (
                        <bdi>{label}</bdi>
                      )}
                      {incomplete && (
                        <small className={css.PillBadge}>{t(`${codex}.partial`)}</small>
                      )}
                    </span>
                    <Amounts tokens={tokens} usd={usd} />
                  </li>
                ))}
              </ul>
            </div>
          ))}
        {!!account.history.length && (
          <div>
            <h4 className={css.SectionHeading}>{t(`${codex}.history`)}</h4>
            <ul className={css.PersonalList}>
              {[...account.history]
                .sort((a, b) => Date.parse(b.observed_at) - Date.parse(a.observed_at))
                .map((point, i) => (
                  <li className={css.PersonalLine} key={`${point.id}:${point.observed_at}:${i}`}>
                    <span>
                      {resetLabel(point.id)} ·{' '}
                      <time dateTime={point.observed_at}>
                        {time.format(Date.parse(point.observed_at))}
                      </time>
                    </span>
                    <strong>
                      {t(`${codex}.used`, {
                        percent: formatWholePercent(point.used_percent, language),
                      })}
                    </strong>
                    {point.resets_at && (
                      <span className={css.MutedText}>
                        {t('mindroomUi.usage.resetsAt', {
                          time: time.format(Date.parse(point.resets_at)),
                        })}
                      </span>
                    )}
                  </li>
                ))}
            </ul>
          </div>
        )}
      </div>
    </details>
  );
}

function Account({ account, now }: { account: PersonalCodexAccount; now: number }) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const {
    connection,
    incomplete,
    reported_tokens_7d,
    api_equivalent_usd_7d,
    limits_observed_at,
    stale,
    windows,
  } = account;
  const title = connection ?? t(`${codex}.defaultConnection`);
  const active = windows.filter((window) => !quotaExpired(window, now));
  const observed = limits_observed_at && utc(language).format(Date.parse(limits_observed_at));
  return (
    <article className={css.AccountCard} aria-label={title}>
      <div className={css.RowBetween}>
        <div className={css.RowWrap}>
          <ProviderModelIcon provider="codex" size={20} />
          <h3 className={css.SectionHeading}>
            <bdi>{title}</bdi>
          </h3>
          {incomplete && <span className={css.PillBadge}>{t(`${codex}.partial`)}</span>}
        </div>
        <Amounts tokens={reported_tokens_7d} usd={api_equivalent_usd_7d} total />
      </div>
      <div className={css.WindowsList}>
        {active.map((window) => {
          const pace = quotaProjection(account, window, now);
          return (
            <div key={window.id}>
              <QuotaBar
                window={{ ...window, label: shortWindowTag(window, language), detail: undefined }}
                provider="codex"
                now={now}
                showPace={false}
              />
              {pace !== undefined && (
                <p className={css.MutedText}>
                  {pace >= 100
                    ? t(`${codex}.paceExhausted`)
                    : t(`${codex}.pace`, { percent: formatWholePercent(pace, language) })}
                </p>
              )}
            </div>
          );
        })}
        {active.length !== windows.length && (
          <p className={css.NoLimitNote}>{t(`${codex}.expired`)}</p>
        )}
        {!windows.length && (
          <p className={css.NoLimitNote}>{t('mindroomUi.usage.limitsUnavailable')}</p>
        )}
      </div>
      {observed && (
        <p className={css.MutedText}>
          {t(`${codex}.observed`, { time: observed })}
          {stale && <> · {t('mindroomUi.usage.stale')}</>}
        </p>
      )}
      <Details account={account} />
    </article>
  );
}

type SectionProps = {
  options: SelectOption[];
  selected?: string;
  select: (value: string) => void;
  report?: PersonalCodexUsage;
  loading: boolean;
  failed?: boolean;
  refresh: () => void;
};

export function PersonalCodexSection(props: SectionProps) {
  const { options, selected, select, report, loading, failed, refresh } = props;
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const titleId = useId();
  const now = useMinuteClock(Boolean(report?.accounts.length), report?.as_of ?? undefined);
  const server = options.find(({ value }) => selected === value);
  const status =
    !server || failed
      ? 'unavailable'
      : report?.pending
        ? 'pending'
        : loading
          ? 'loading'
          : !report?.accounts.length
            ? 'empty'
            : undefined;
  const asOf = report?.as_of && utc(language).format(Date.parse(report.as_of));
  return (
    <section className={css.PersonalStack} aria-labelledby={titleId}>
      <div className={css.RowBetween}>
        <h2 className={css.SectionHeading} id={titleId}>
          {t(`${codex}.title`)}
        </h2>
        <div className={css.RowWrap}>
          {server && options.length === 1 ? (
            <bdi className={css.PersonalServer}>{server.label}</bdi>
          ) : (
            !!options.length && (
              <div className={css.RuntimePicker}>
                <Select
                  ariaLabel={t(`${codex}.server`)}
                  size="sm"
                  value={server?.value}
                  onChange={select}
                  options={options}
                />
              </div>
            )
          )}
          <button
            className={css.ActionButton}
            type="button"
            disabled={loading}
            aria-label={t(`${codex}.refresh`)}
            onClick={refresh}
          >
            <IconRefresh size={15} aria-hidden="true" />
            {t('mindroomUi.usage.refresh')}
          </button>
        </div>
      </div>
      <p className={css.MutedText}>{t(`${codex}.description`)}</p>
      {asOf && <p className={css.MutedText}>{t(`${codex}.asOf`, { time: asOf })}</p>}
      <div aria-live="polite" className={css.MutedText} hidden={!status}>
        {status && t(`${codex}.${status}`)}
      </div>
      {!!report?.accounts.length && (
        <div className={css.PersonalGrid} key={selected}>
          {report.accounts.map((account) => (
            <Account key={account.connection ?? ''} account={account} now={now} />
          ))}
        </div>
      )}
    </section>
  );
}
