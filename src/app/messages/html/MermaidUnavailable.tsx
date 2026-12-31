import { type ReactNode, useId, useRef, useState } from 'react';
import classNames from 'classnames';
import { Icon, Icons } from 'folds';
import { IconSitemap } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import { MarginSpaced } from '../../rich-text/CustomHtml.css';
import { useRevealOnOpen } from '../../ui/disclosureReveal';
import { Surface } from '../../ui/styles/MessageDisclosure.css';
import { AskAgentToFix } from '../AskAgentToFix';
import { MAX_ERROR_DETAIL, MermaidSyntaxError } from './lazyMermaid';
import * as css from './MermaidBlock.css';

export function MermaidUnavailable({
  source,
  error,
  children,
}: {
  source: string;
  error: unknown;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const id = useId();
  const toggleRef = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef<HTMLDetailsElement>(null);
  const armReveal = useRevealOnOpen(open, toggleRef, drawerRef);
  const syntax = error instanceof MermaidSyntaxError ? error : undefined;
  const rawDetail = error instanceof Error ? error.message.slice(0, MAX_ERROR_DETAIL) : undefined;
  return (
    <div className={classNames(Surface, MarginSpaced)}>
      <div
        className={css.FailedHeader}
        data-code-block-actions="disclosure"
        data-find-ignore="true"
      >
        {/* eslint-disable-next-line mindroom/no-raw-button -- This sibling disclosure reuses the Quiet Glass disclosure header. */}
        <button
          type="button"
          ref={toggleRef}
          className={css.FailedToggle}
          aria-expanded={open}
          aria-controls={id}
          data-message-disclosure-toggle=""
          onClick={() => {
            if (!open) armReveal();
            setOpen(!open);
          }}
        >
          <IconSitemap size={16} aria-hidden />
          <span className={css.FailedLabel}>{t('messageCodeBlock.diagramUnavailable')}</span>
          <Icon size="50" src={open ? Icons.ChevronTop : Icons.ChevronBottom} aria-hidden />
        </button>
        {syntax && (
          <AskAgentToFix
            source={source}
            diagnostic={syntax.message}
            prompt={t('messageCodeBlock.fixPrompt')}
            summary={t('messageCodeBlock.fixContext')}
            tooLargeMessage={t('messageCodeBlock.fixTooLarge')}
          />
        )}
      </div>
      {/* Find can open a native drawer before measuring a source match inside it. */}
      <details
        ref={drawerRef}
        id={id}
        open={open}
        onToggle={(event) => {
          if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
        }}
      >
        <summary hidden />
        <div className={css.FailedBody}>
          <p data-find-ignore="true">
            {syntax
              ? t('messageCodeBlock.diagramSyntax')
              : t('messageCodeBlock.diagramRenderFailed')}
          </p>
          {children}
          {rawDetail && (
            <details data-find-ignore="true">
              <summary>{t('mindroomUi.messages.runError.technicalDetails')}</summary>
              <pre className={css.ParserDetail} dir="auto">
                {rawDetail}
              </pre>
            </details>
          )}
        </div>
      </details>
    </div>
  );
}
