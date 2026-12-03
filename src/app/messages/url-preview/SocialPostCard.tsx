import { useId, useState } from 'react';
import { Box, Button, Icon, Icons, Text, color } from 'folds';
import { useTranslation } from 'react-i18next';
import { revealDirectionControls } from '../../ui/directional';
import type { PreviewAuthor, PreviewPost, PreviewQuote } from './normalizePreview';
import { external } from './UrlPreview';
import { PostMedia, PreviewImage, PreviewPicture } from './UrlPreviewMedia';
import * as css from './UrlPreview.css';
import * as mediaCss from './UrlPreviewCard.css';

function Author({
  author,
  createdAt,
  small,
}: {
  author: PreviewAuthor;
  createdAt?: string;
  small?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const name = revealDirectionControls(author.name);
  const date = createdAt ? new Date(createdAt) : undefined;
  return (
    <Box alignItems="Center" gap="200" style={{ minInlineSize: 0 }}>
      <span aria-hidden="true" className={`${css.Avatar} ${small ? css.SmallAvatar : ''}`}>
        <Text size="B300">{Array.from(name.trim())[0]?.toLocaleUpperCase()}</Text>
        <PreviewPicture mxc={author.avatar} size="avatar" />
      </span>
      <Box direction="Column" style={{ minInlineSize: 0 }}>
        <Box alignItems="Center" gap="100">
          <Text truncate size={small ? 'T200' : 'T300'} className={css.Title}>
            {name}
          </Text>
          {author.verified && (
            <Icon
              src={Icons.Check}
              size="100"
              role="img"
              aria-label={t('sharedUi.urlPreview.verified')}
              style={{ color: color.Primary.Main, flexShrink: 0 }}
            />
          )}
        </Box>
        <Text truncate size="B300" priority="300">
          {author.handle && `@${revealDirectionControls(author.handle)}`}
          {date && Number.isFinite(date.getTime()) && (
            <>
              {author.handle && ' · '}
              <time dateTime={date.toISOString()}>
                {date.toLocaleDateString(i18n.resolvedLanguage, { dateStyle: 'medium' })}
              </time>
            </>
          )}
        </Text>
      </Box>
    </Box>
  );
}

function Quote({ quote }: { quote: PreviewQuote }) {
  return (
    <Box
      as={quote.url ? 'a' : 'div'}
      {...(quote.url && { href: quote.url, ...external })}
      className={`${css.Quote} ${css.Link}`}
      gap="200"
      justifyContent="SpaceBetween"
    >
      <Box direction="Column" gap="100" style={{ minInlineSize: 0 }}>
        <Author author={quote.author} createdAt={quote.createdAt} small />
        <Text size="T200" priority="300" className={`${css.PostText} ${css.Clamp({ lines: 4 })}`}>
          {revealDirectionControls(quote.text)}
        </Text>
        {quote.host && (
          <Text size="B300" priority="300" className={css.Destination}>
            <bdi>{revealDirectionControls(quote.host)}</bdi>
          </Text>
        )}
      </Box>
      {quote.thumbnail && (
        <span className={css.QuoteThumb}>
          <PreviewPicture mxc={quote.thumbnail} size="square" />
        </span>
      )}
    </Box>
  );
}

export function SocialPostCard({
  post,
  url,
  host,
  compact,
}: {
  post: PreviewPost;
  url: string;
  host: string;
  compact: boolean;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const textId = useId();
  const platform = post.platform === 'x' ? 'X' : 'Bluesky';
  const body = post.text || (compact ? post.quote?.text : undefined);
  const long = post.text.length > 380 || post.text.split('\n', 9).length > 8;
  const lines = compact ? 3 : long && !expanded ? 8 : undefined;
  const thumb = compact
    ? post.media.find((item) => item.kind === 'image' || item.thumbnail)
    : undefined;
  const poster = thumb?.thumbnail ?? post.quote?.thumbnail;
  return (
    <>
      {thumb?.kind === 'image' ? (
        <PreviewImage mxc={thumb.url} alt={thumb.alt} size="square" className={mediaCss.Square} />
      ) : (
        compact &&
        poster && (
          <div className={mediaCss.Square}>
            <PreviewPicture mxc={poster} size="square" />
          </div>
        )
      )}
      <Box className={css.Body} direction="Column" gap={compact ? '100' : '200'}>
        <Box alignItems="Center" justifyContent="SpaceBetween" gap="200">
          <Author author={post.author} createdAt={post.createdAt} small={compact} />
          <Text as="a" href={url} {...external} size="B300" className={`${css.Badge} ${css.Link}`}>
            {platform}
          </Text>
        </Box>
        {body && (
          <Text
            as="p"
            size="T300"
            id={textId}
            className={`${css.PostText} ${lines ? css.Clamp({ lines }) : ''}`}
          >
            {revealDirectionControls(body)}
          </Text>
        )}
        {!compact && long && (
          <Button
            variant="Secondary"
            fill="None"
            size="300"
            style={{ alignSelf: 'start' }}
            aria-expanded={expanded}
            aria-controls={textId}
            onClick={() => setExpanded(!expanded)}
          >
            <Text size="B300">
              {t(expanded ? 'sharedUi.urlPreview.showLess' : 'sharedUi.urlPreview.showMore')}
            </Text>
          </Button>
        )}
        {!compact && <PostMedia media={post.media} title={platform} />}
        {!compact && post.quote && <Quote quote={post.quote} />}
        <Box justifyContent="SpaceBetween" gap="200" style={{ minInlineSize: 0 }}>
          <Text size="B300" priority="300" className={css.Destination}>
            <bdi>{revealDirectionControls(host)}</bdi>
          </Text>
          {!compact && (
            <Text
              as="a"
              href={url}
              {...external}
              size="B300"
              priority="300"
              className={css.Link}
              style={{ flexShrink: 0 }}
            >
              {t('sharedUi.urlPreview.openPost')}
            </Text>
          )}
        </Box>
      </Box>
    </>
  );
}
