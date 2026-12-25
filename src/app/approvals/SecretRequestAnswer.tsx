import { useId, useLayoutEffect, useRef, useState, type MutableRefObject } from 'react';
import { useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { Icon, Icons, Text } from 'folds';
import { IconCircle, IconCircleDot } from '@tabler/icons-react';
import { isRecord } from '../lib/isRecord';
import { isComposingKey } from '../lib/keyboard';
import { useAppLanguageCode } from '../i18n/useAppLanguageCode';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { formatLifetime } from '../lib/time';
import type { SecretKeep, SecretRequest } from '../matrix/protocol/secretRequest';
import { settingsModalAtom } from '../navigation/settingsModal';
import { SettingsPages } from '../navigation/settingsPages';
import { useReportUnsavedAnswer } from '../navigation/unsavedMessageAnswers';
import { MindroomServerError } from '../lib/mindroomRequestError';
import {
  SecretRequestPinsMissingError,
  sendSecretRequestAnswer,
} from '../computer/sendSecretRequestAnswer';
import { useAgentMindroomServer } from '../computer/useAgentMindroomServer';
import { KitButton } from '../ui/kit/Button';
import { Button as kitButton } from '../ui/kit/Button.css';
import { TextField } from '../ui/kit/TextField';
import { IsolatedText, isolateInSentence } from '../ui/directional';
import { IconButton } from '../ui/glass/GlassPrimitives';
import * as sectionCss from './ThreadApprovals.css';
import * as css from './SecretRequestCard.css';

/** A refusal's detail is shown up to this many characters. */
const MAX_DETAIL_LENGTH = 300;

/** What the requester's answer did while the card still reads pending, until the agent edits it. */
export type Answer = 'saved' | 'declined' | 'inactive' | 'sending' | 'unconfirmed';

/** The keeps a temporary secret's card offers, the one that stores nothing first. */
const KEEPS: readonly SecretKeep[] = ['memory', 'disk'];

const KEEP_KEYS = {
  memory: 'mindroomUi.messages.secretRequestCard.temporary.keep.memory',
  disk: 'mindroomUi.messages.secretRequestCard.temporary.keep.disk',
} as const satisfies Record<SecretKeep, string>;

/** The `detail` of a refusal, cut to a readable length; undefined when it carries none. */
const readDetail = async (response: Response): Promise<string | undefined> => {
  const body: unknown = await response.json().catch(() => undefined);
  const detail = isRecord(body) ? body.detail : undefined;
  return typeof detail === 'string' && detail.trim()
    ? detail.trim().slice(0, MAX_DETAIL_LENGTH)
    : undefined;
};

/**
 * The requester's masked field with Save and Decline, and for a temporary secret the choice of how
 * long MindRoom keeps it. The key stays in the field, uncontrolled, so that neither React's state
 * nor the field's `value` attribute holds it, until it goes to the origin `useAgentMindroomServer`
 * allows for the asking agent; it is cleared once the server took it or the request is gone.
 */
export function SecretRequestAnswer({
  request,
  roomId,
  agentUserId,
  keyboardAnswer,
  answer,
  onAnswer,
}: {
  request: SecretRequest;
  roomId: string;
  agentUserId: string;
  /**
   * Whether an answer from the keyboard is on its way or was taken; the card then takes the focus
   * when the form goes away.
   */
  keyboardAnswer: MutableRefObject<boolean>;
  answer?: Answer;
  onAnswer: (answer?: Answer) => void;
}) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const mx = useMatrixClient();
  const openSettings = useSetAtom(settingsModalAtom);
  const { apiUrl, pending, isCurrentOrigin } = useAgentMindroomServer(mx, roomId, agentUserId);
  const unavailable = !pending && !apiUrl;
  const temporary = request.kind === 'temporary' ? request : undefined;
  // A new service this client cannot show is never saved here, but the person can still decline.
  const declineOnly = request.kind === 'key' && request.newService === null;
  const keeps = temporary ? KEEPS.filter((name) => temporary.keep[name] !== undefined) : [];
  // Memory unless the person chooses the file, or the card offers only the file.
  const [keep, setKeep] = useState(keeps[0]);
  const keepLabelId = useId();
  const field = useRef<HTMLInputElement>(null);
  const [hasKey, setHasKey] = useState(false);
  useReportUnsavedAnswer(!unavailable && !declineOnly && hasKey);
  const [visible, setVisible] = useState(false);
  const sending = answer === 'sending';
  const uncertain = answer === 'unconfirmed';
  const attempt = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(
    () => () => attempt.current?.abort(),
    [mx, roomId, agentUserId, request.requestId, apiUrl]
  );
  const [feedback, setError] = useState<string>();
  const error = uncertain ? t('mindroomUi.messages.secretRequestCard.outcomeUnknown') : feedback;
  const errorId = useId();
  const area = useRef<HTMLDivElement>(null);
  // A second press before the first answer arrives sends nothing, on a busy button too.
  const sendingRef = useRef(false);
  // Whether a pointer pressed Save or Decline for the answer about to start; where focus sits says
  // nothing, as Safari and iOS leave it in the field after a tap on Save. Enter in the field clicks
  // Save with no pointer (`detail` 0), as a key on a focused button does.
  const pointerPress = useRef(false);
  const notePress = (event: { detail: number }) => {
    pointerPress.current = event.detail > 0;
  };

  // Gone without an answer from the keyboard (after a pointer answer, at the deadline, or with the
  // agent's edit): focus left in the form or the choice above it goes before they do, since
  // removing the focused element fires no blur. Left there, it would keep the row's toolbar and a
  // phone's keyboard up.
  useLayoutEffect(() => {
    const element = area.current;
    return () => {
      const focused = document.activeElement;
      if (!keyboardAnswer.current && focused instanceof HTMLElement && element?.contains(focused)) {
        focused.blur();
      }
    };
  }, [keyboardAnswer]);

  if (unavailable && uncertain) {
    return (
      <Text as="p" size="T200" role="alert">
        {error}
      </Text>
    );
  }
  if (unavailable) {
    // Never the published host: a person who trusts their own MindRoom server names it in Settings.
    return (
      <>
        <Text size="T200">{t('mindroomUi.messages.secretRequestCard.unavailable')}</Text>
        <Text size="T200" className={sectionCss.SectionMeta}>
          {t('mindroomUi.messages.secretRequestCard.unavailableHint', {
            page: t('featureUi.settings.menu.pages.agentsServers'),
          })}
        </Text>
        <div className={sectionCss.Actions}>
          <KitButton
            onClick={() =>
              openSettings({
                initialPage: SettingsPages.MindroomPage,
                initialSetting: 'computerServerInUse',
              })
            }
          >
            {t('commandPalette.actions.openSettings')}
          </KitButton>
        </div>
      </>
    );
  }

  const ready = !pending && !!apiUrl;
  let saveLabel = t('mindroomUi.messages.secretRequestCard.save');
  if (temporary) saveLabel = t('mindroomUi.messages.secretRequestCard.temporary.send');
  else if (request.kind === 'key' && request.replaces) {
    saveLabel = t('mindroomUi.messages.secretRequestCard.replaceKey');
  }
  const showLabel = temporary
    ? t('mindroomUi.messages.secretRequestCard.temporary.show')
    : t('mindroomUi.messages.secretRequestCard.showKey');
  const hideLabel = temporary
    ? t('mindroomUi.messages.secretRequestCard.temporary.hide')
    : t('mindroomUi.messages.secretRequestCard.hideKey');

  const send = async (decline: boolean) => {
    const secret = field.current?.value ?? '';
    const byPointer = pointerPress.current;
    pointerPress.current = false;
    if (pending || !apiUrl || sendingRef.current || uncertain) return;
    if (!decline && secret.trim() === '') return;
    sendingRef.current = true;
    keyboardAnswer.current = !byPointer;
    let result: Answer | undefined;
    onAnswer('sending');
    setError(undefined);
    try {
      const stop = new AbortController();
      attempt.current = stop;
      const response = await sendSecretRequestAnswer(
        mx,
        apiUrl,
        roomId,
        agentUserId,
        request,
        // Only a temporary secret has a keep to choose.
        JSON.stringify(decline ? { decline: true } : keep ? { secret, keep } : { secret }),
        () => isCurrentOrigin(apiUrl),
        stop.signal
      );
      const inactive =
        response.status === 404 &&
        (await readDetail(response)) === 'This request is no longer active.';
      if (response.status === 204 || inactive) {
        if (field.current) field.current.value = '';
        result = inactive ? 'inactive' : decline ? 'declined' : 'saved';
        return;
      }
      const detail =
        response.status === 403 || response.status === 422 ? await readDetail(response) : undefined;
      setError(
        detail ?? t(response.status >= 500 ? 'errors.serverProblem' : 'errors.serverRefused')
      );
    } catch (caught) {
      if (caught instanceof MindroomServerError && caught.outcomeUnknown) {
        if (field.current) field.current.value = '';
        setHasKey(false);
        setVisible(false);
        result = 'unconfirmed';
      } else if (caught instanceof SecretRequestPinsMissingError) {
        setError(t('mindroomUi.messages.secretRequestCard.connectOnce'));
      } else if (caught instanceof MindroomServerError && caught.status === 429) {
        setError(t('errors.rateLimited'));
      } else {
        setError(
          caught instanceof MindroomServerError && caught.status === 413
            ? t('mindroomUi.messages.secretRequestCard.tooLargeOffline')
            : caught instanceof MindroomServerError && caught.status === 0
              ? t('errors.noConnection')
              : t('mindroomUi.messages.secretRequestCard.unavailable')
        );
      }
    } finally {
      attempt.current = undefined;
      sendingRef.current = false;
      // A confirmed answer can move the focus when its form goes away.
      if (!result || result === 'unconfirmed') keyboardAnswer.current = false;
      onAnswer(result);
    }
  };

  return (
    <div ref={area} className={css.Answer}>
      {request.url && !declineOnly && (
        // The agent chose the page, so the button names its host as the browser reads it.
        <a
          href={request.url}
          target="_blank"
          rel="noreferrer noopener"
          className={classNames(css.Link, kitButton({ tone: 'neutral', size: 'md', fill: 'Soft' }))}
        >
          <Text size="B300" className={css.LinkText}>
            <IsolatedText
              text={t('mindroomUi.messages.secretRequestCard.openLink', {
                host: isolateInSentence(new URL(request.url).host),
              })}
            />
          </Text>
          <Icon size="100" src={Icons.External} aria-hidden />
        </a>
      )}
      {temporary && (
        <div role="radiogroup" aria-labelledby={keepLabelId} className={css.Keep}>
          <Text id={keepLabelId} size="T200" className={sectionCss.SectionMeta}>
            {t('mindroomUi.messages.secretRequestCard.temporary.keepFor')}
          </Text>
          {keeps.map((name, index) => {
            const selected = keep === name;
            const Marker = selected ? IconCircleDot : IconCircle;
            return (
              // eslint-disable-next-line mindroom/no-raw-button -- Keep-for radios lay out their marker and wrapping label directly on the segment.
              <button
                key={name}
                type="button"
                role="radio"
                aria-checked={selected}
                data-keep={name}
                tabIndex={selected ? 0 : -1}
                className={classNames(
                  kitButton({
                    tone: selected ? 'primary' : 'neutral',
                    size: 'sm',
                    fill: selected ? 'Soft' : 'None',
                  }),
                  css.KeepOption
                )}
                onClick={() => setKeep(name)}
                onKeyDown={(event) => {
                  if (
                    event.defaultPrevented ||
                    event.altKey ||
                    event.ctrlKey ||
                    event.metaKey ||
                    event.shiftKey ||
                    isComposingKey(event)
                  ) {
                    return;
                  }
                  const { key } = event;
                  const step =
                    key === 'ArrowDown' || key === 'ArrowRight'
                      ? 1
                      : key === 'ArrowUp' || key === 'ArrowLeft'
                        ? -1
                        : 0;
                  if (!step) return;
                  const next = keeps[(index + step + keeps.length) % keeps.length]!;
                  event.preventDefault();
                  event.stopPropagation();
                  setKeep(next);
                  event.currentTarget.parentElement
                    ?.querySelector<HTMLButtonElement>(`[data-keep="${next}"]`)
                    ?.focus();
                }}
              >
                <Marker size={14} aria-hidden />
                {t(KEEP_KEYS[name], {
                  duration: formatLifetime(temporary.keep[name] ?? 0, language),
                })}
              </button>
            );
          })}
        </div>
      )}
      <form
        className={css.AnswerForm}
        onSubmit={(event) => {
          event.preventDefault();
          void send(false);
        }}
      >
        {!declineOnly && (
          <div className={sectionCss.DenyField}>
            <TextField
              ref={field}
              className={visible ? undefined : css.Masked}
              type="text"
              ariaLabel={
                request.kind === 'temporary'
                  ? t('mindroomUi.messages.secretRequestCard.temporary.field', {
                      variable: request.env,
                    })
                  : t('mindroomUi.messages.secretRequestCard.title', { name: request.displayName })
              }
              error={error}
              placeholder={
                request.placeholder ??
                (temporary
                  ? t('mindroomUi.messages.secretRequestCard.temporary.placeholder')
                  : t('mindroomUi.messages.secretRequestCard.placeholder'))
              }
              readOnly={uncertain}
              onChange={(event) => setHasKey(event.currentTarget.value.trim() !== '')}
              // Not a sign-in field: browsers and password managers neither fill nor save it.
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              data-1p-ignore
              data-lpignore="true"
              data-bwignore
              data-form-type="other"
              after={
                <IconButton
                  type="button"
                  variant="Background"
                  size="300"
                  radii="300"
                  aria-label={visible ? hideLabel : showLabel}
                  aria-pressed={visible}
                  onClick={() => setVisible((current) => !current)}
                >
                  <Icon size="100" src={visible ? Icons.EyeBlind : Icons.Eye} />
                </IconButton>
              }
            />
          </div>
        )}
        <div className={classNames(sectionCss.Actions, error && css.ErrorActions)}>
          <KitButton
            tone="critical"
            className={css.Busy}
            disabled={!ready}
            aria-disabled={sending || uncertain || undefined}
            aria-describedby={declineOnly && error ? errorId : undefined}
            onClick={(event) => {
              notePress(event);
              void send(true);
            }}
          >
            {t('mindroomUi.messages.secretRequestCard.decline')}
          </KitButton>
          {!declineOnly && (
            <KitButton
              type="submit"
              tone="primary"
              // Busy, not disabled, while the answer is on its way: a disabled button would drop its
              // keyboard focus to the page.
              className={css.Busy}
              disabled={!ready || (!hasKey && !uncertain)}
              aria-disabled={sending || uncertain || undefined}
              onClick={notePress}
            >
              {saveLabel}
            </KitButton>
          )}
        </div>
      </form>
      {apiUrl && (
        <Text size="T200" className={sectionCss.SectionMeta}>
          {t('mindroomUi.messages.secretRequestCard.sentTo', { host: new URL(apiUrl).host })}
        </Text>
      )}
      {declineOnly && error && (
        <Text as="p" id={errorId} size="T200" role="alert">
          {error}
        </Text>
      )}
    </div>
  );
}
