import React from 'react';
import classNames from 'classnames';
import {
  ArgumentField,
  ArgumentFields,
  orderArgumentFields,
  pickPreviewFields,
  type PreviewCaptions,
  toArgumentFields,
} from './argumentFields';
import * as css from './ApprovalArgumentFields.css';
import { ownDirectionLine } from '../ui/directional';

// A clamped preview shows each value on its own lines, so blank lines would hide the text.
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

function FieldRows({
  fields,
  clamp,
  wideCode,
  literal,
  captions,
}: {
  fields: ArgumentField[];
  clamp: boolean;
  wideCode: boolean;
  literal?: boolean;
  captions?: PreviewCaptions;
}) {
  const whitespace = literal && css.Literal;
  const shown = (text: string) => (clamp ? oneLine(text) : text);
  const shownCommand = (text: string) => (clamp ? text.replace(/^(?:[ \t]*\r?\n)+/, '') : text);
  return (
    <dl className={css.Fields} data-wide-code={wideCode || undefined}>
      {fields.map(({ key, value }) => (
        <React.Fragment key={key}>
          <dt className={classNames(css.Key, whitespace)}>
            {typeof captions?.[key] === 'string' ? captions[key] : key}
          </dt>
          <dd className={classNames(css.Value, whitespace)}>
            {value.kind === 'nested' ? (
              <FieldRows fields={value.fields} clamp={clamp} wideCode={wideCode} />
            ) : value.kind === 'json' || (wideCode && key.toLowerCase() === 'command') ? (
              <pre className={classNames(css.Code, clamp && css.Clamped)}>
                {value.kind === 'json' ? shown(value.text) : shownCommand(value.text)}
              </pre>
            ) : (
              <span
                className={classNames(value.kind === 'scalar' && css.Scalar, clamp && css.Clamped)}
                {...ownDirectionLine}
              >
                {shown(value.text)}
              </span>
            )}
          </dd>
        </React.Fragment>
      ))}
    </dl>
  );
}

/** Tool arguments as labeled fields; `limit` shows a clamped preview of the most telling fields. */
export function ApprovalArgumentFields({
  value,
  limit,
  wideCode = false,
  literal = false,
  captions,
  parse = toArgumentFields,
}: {
  value: unknown;
  limit?: number;
  wideCode?: boolean;
  literal?: boolean;
  captions?: PreviewCaptions;
  parse?: (value: unknown) => ArgumentFields;
}) {
  const parsed = literal ? toArgumentFields(value, true) : parse(value);
  if ('raw' in parsed) {
    return parsed.raw ? (
      <pre className={classNames(css.Code, limit !== undefined && css.Clamped)}>
        {limit === undefined ? parsed.raw : oneLine(parsed.raw)}
      </pre>
    ) : null;
  }
  const fields =
    limit === undefined
      ? orderArgumentFields(parsed.fields)
      : pickPreviewFields(parsed.fields, limit, captions);
  return fields.length > 0 ? (
    <FieldRows
      fields={fields}
      clamp={limit !== undefined}
      wideCode={wideCode}
      literal={literal}
      captions={limit === undefined ? undefined : captions}
    />
  ) : null;
}
