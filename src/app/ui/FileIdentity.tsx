import classNames from 'classnames';
import { Text } from 'folds';
import { FALLBACK_MIMETYPE, getFileNameExt, getMimeTypeBase } from '../lib/mimeTypes';
import { revealDirectionControls } from './directional';
import * as css from './FileIdentity.css';

export function fileIdentity(name: string, mimeType: string) {
  const mime = getMimeTypeBase(mimeType);
  const ext = getFileNameExt(name).toLowerCase();
  // A filename is only a hint when the sender has no concrete MIME type.
  const unknown = !mime || mime === FALLBACK_MIMETYPE || mime === 'application/unknown';
  const identity = <Kind extends string>(kind: Kind, suffix?: string) => ({
    kind,
    suffix: unknown || suffix === ext ? ext : '',
  });
  if (mime === 'application/pdf' || (unknown && ext === 'pdf')) return identity('pdf', 'pdf');
  const archive =
    /^application\/(?:x-)?(zip(?:-compressed)?|gzip|7z-compressed|rar(?:-compressed)?|tar|bzip2|xz|zstd)$|^application\/vnd\.(rar)$/.exec(
      mime
    );
  if (archive || (unknown && /^(zip|gz|7z|rar|tar|bz2|xz|zst)$/.test(ext))) {
    const format = (archive?.[1] ?? archive?.[2])?.replace(/-compressed$/, '');
    const aliases: Readonly<Record<string, string>> = { gzip: 'gz', bzip2: 'bz2', zstd: 'zst' };
    return identity('archive', format && (aliases[format] ?? format));
  }
  if (mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    return identity('sheet', 'xlsx');
  if (mime === 'application/vnd.ms-excel') return identity('sheet', 'xls');
  if (mime === 'application/vnd.oasis.opendocument.spreadsheet') return identity('sheet', 'ods');
  if (mime === 'text/csv') return identity('sheet', 'csv');
  if (mime === 'text/tab-separated-values') return identity('sheet', 'tsv');
  if (/spreadsheet|ms-excel/.test(mime) || (unknown && /^(csv|tsv|xlsx?|ods)$/.test(ext)))
    return identity('sheet');
  if (mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    return identity('document', 'docx');
  if (mime === 'application/msword') return identity('document', 'doc');
  if (mime === 'application/vnd.oasis.opendocument.text') return identity('document', 'odt');
  if (
    /wordprocessing|msword|opendocument\.text|^text\/|^application\/(json|xml)$/.test(mime) ||
    (unknown && /^(docx?|odt|rtf|txt|md|json|log)$/.test(ext))
  )
    return identity('document');
  return { kind: 'generic', suffix: '' } as const;
}

/** Folded paper and pictograms from the Soft Glass file study. */
export function FileArtwork({ kind }: { kind: ReturnType<typeof fileIdentity>['kind'] }) {
  return (
    <svg
      aria-hidden="true"
      className={css.Artwork}
      data-file-kind={kind}
      viewBox="0 0 36 44"
      fill="none"
    >
      <path
        d="M2 6a5 5 0 0 1 5-5h14.8c1.5 0 2.4.6 3.3 1.5l7.5 7.6A4.8 4.8 0 0 1 34 13.5V38a5 5 0 0 1-5 5H7a5 5 0 0 1-5-5Z"
        fill="var(--file-paper)"
        stroke="var(--file-fold)"
        strokeWidth=".9"
      />
      <path
        d="M3 6a4 4 0 0 1 4-4h14v6a5.5 5.5 0 0 0 5.5 5.5H33"
        stroke="white"
        strokeOpacity=".38"
      />
      <path d="M22 1.3v6.4a4.6 4.6 0 0 0 4.6 4.6h7" fill="var(--file-fold)" />
      {kind === 'archive' ? (
        <>
          <path
            fill="var(--file-ink)"
            d="M12 1.5h4v3h-4zm4 3h4v3h-4zm-4 3h4v3h-4zm4 3h4v3h-4zm-4 3h4v3h-4zm4 3h4v3h-4z"
          />
          <path
            d="M13.5 20h5l1.5 7a2.5 2.5 0 0 1-2.5 3h-3a2.5 2.5 0 0 1-2.5-3Z"
            stroke="var(--file-strong)"
            strokeWidth="1.8"
          />
          <path d="M15 27h2" stroke="var(--file-strong)" strokeWidth="1.6" strokeLinecap="round" />
        </>
      ) : kind === 'pdf' ? (
        <>
          <path
            d="M9 10h8M9 15h9M9 20h15"
            stroke="var(--file-ink)"
            strokeWidth="1.7"
            strokeLinecap="round"
          />
          <rect y="25" width="29" height="14" rx="3" fill="#ce4841" />
          <text
            x="14.5"
            y="35.4"
            textAnchor="middle"
            fontFamily="Inter,sans-serif"
            fontWeight="750"
            fontSize="9.5"
            fill="white"
          >
            PDF
          </text>
        </>
      ) : kind === 'sheet' ? (
        <>
          <path
            d="M8 17h20v17H8zM8 23h20M8 28.5h20M15 17v17"
            stroke="var(--file-ink)"
            strokeWidth="1.7"
            strokeLinejoin="round"
          />
          <path fill="var(--file-ink)" d="M8 17h20v5.5H8z" />
        </>
      ) : (
        <path
          d={kind === 'document' ? 'M9 12h8M9 19h18M9 25h18M9 31h12' : 'M10 19h16M10 25h16M10 31h9'}
          stroke="var(--file-ink)"
          strokeWidth="1.7"
          strokeLinecap="round"
        />
      )}
    </svg>
  );
}

// Keep compound archive extensions together; otherwise keep the extension or a short tail.
const NAME_TAIL = /(?:\.[\p{L}\p{N}_+-]{1,10}\.(?:zip|gz|bz2|xz|zst)|\.[\p{L}\p{N}_+-]{1,10})$/iu;

export function FileName({ name, searchable }: { name: string; searchable?: boolean }) {
  const safeName = revealDirectionControls(name);
  // Wrapping a spoofed name is intentional: never clip a revealed direction control.
  const warned = safeName !== name;
  const suffix = NAME_TAIL.exec(safeName)?.[0];
  const split =
    suffix && suffix.length < safeName.length
      ? safeName.length - suffix.length
      : /(?<=.{8}).{6}$/su.exec(safeName)?.index;
  return (
    <Text
      as="bdi"
      size="T300"
      className={classNames(css.Name, warned && css.NameWarning)}
      title={safeName}
      data-find-searchable={searchable ? 'body' : undefined}
    >
      {warned ? (
        safeName
      ) : (
        <>
          <span className={css.NamePart}>
            {split === undefined ? safeName : safeName.slice(0, split)}
          </span>
          {split !== undefined && <span className={css.NamePart}>{safeName.slice(split)}</span>}
        </>
      )}
    </Text>
  );
}
