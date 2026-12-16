import { createContext, type ComponentProps, type ReactNode, type RefObject } from 'react';
import classNames from 'classnames';
import { Box, Text, as } from 'folds';
import { useObjectRef } from 'react-aria';
import type { MessageSpacing } from '../../preferences/settings';
import { MESSAGE_LAYOUT_GAP } from './config';
import * as css from './layout.css';

type MessageBaseProps = {
  space?: MessageSpacing;
  /** A follow-up from the same sender: no gap and no header. */
  collapse?: boolean;
  embedded?: boolean;
  /** Passed for state events; adds no styling, and is kept off the DOM. */
  autoCollapse?: boolean;
  highlight?: boolean;
  selected?: boolean;
};

/** The row of one timeline event, with spacing, highlight, and selection. */
export const MessageBase = as<'div', MessageBaseProps>(
  ({ className, space, collapse, embedded, autoCollapse, highlight, selected, ...props }, ref) => (
    <div
      {...props}
      ref={ref}
      className={classNames(
        css.MessageBase({ space, collapse, embedded, highlight, selected }),
        className
      )}
    />
  )
);

/** The avatar slot of a message: centered in the avatar column, aligned to the first line. */
export const AvatarBase = as<'span'>(({ as: AsAvatarBase = 'span', className, ...props }, ref) => (
  <AsAvatarBase {...props} ref={ref} className={classNames(css.AvatarBase, className)} />
));

type LayoutProps = {
  before?: ReactNode;
};

/** Avatar beside the content, or beside just the header in the phone reading layout. */
export const ModernLayout = as<'div', LayoutProps & { header?: ReactNode; reading?: boolean }>(
  ({ before, header, reading, className, children, ...props }, ref) => (
    <Box
      gap={MESSAGE_LAYOUT_GAP}
      alignItems="Start"
      className={classNames(reading && css.ReadingLayout, className)}
      {...props}
      ref={ref}
    >
      {(!reading || header) && <div className={css.AvatarColumn}>{before}</div>}
      <div className={reading ? css.ReadingContent : css.LayoutContent}>
        {header}
        <div className={css.ModernBody} data-reading-body={reading ? '' : undefined}>
          {children}
        </div>
      </div>
    </Box>
  )
);

/** Header and body on one dense line. */
export const CompactLayout = as<'div', LayoutProps>(({ before, children, ...props }, ref) => (
  <Box gap="200" alignItems="Baseline" {...props} ref={ref}>
    <Box shrink="No">{before}</Box>
    <div className={css.LayoutContent}>{children}</div>
  </Box>
));

/**
 * Avatar beside a bubble holding the header and body. The reader's own messages (`own`) mirror it:
 * the bubble on the end side with the avatar after it, its text still from the leading edge.
 */
export const BubbleLayout = as<'div', LayoutProps & { header?: ReactNode; own?: boolean }>(
  ({ before, header, own = false, children, ...props }, ref) => (
    <Box
      gap={MESSAGE_LAYOUT_GAP}
      direction={own ? 'RowReverse' : 'Row'}
      alignItems="Start"
      {...props}
      ref={ref}
    >
      <div className={css.AvatarColumn}>{before}</div>
      <div className={css.LayoutContent}>
        <div className={classNames(css.BubbleContent, own && css.OwnBubble)}>
          {header}
          {children}
        </div>
      </div>
    </Box>
  )
);

/** How the sender stands in the room, which colours the name (see `getSenderNameTone`). */
export type UsernameTone = 'lead' | 'moderator' | 'member';

/** The sender name in a message header; callers render it as a button that opens the profile. */
export const Username = as<'span', { tone?: UsernameTone }>(
  ({ as: Tag = 'span', className, tone, ...props }, ref) => (
    <Tag ref={ref} {...props} className={classNames(css.Username({ tone }), className)} />
  )
);

/**
 * The emphasized part of a sender name. It reads in its own direction, as the members panel shows
 * it, so an Arabic name that ends in a Latin letter keeps one order on the whole screen.
 */
export const UsernameBold = as<'b'>(({ as: AsBold = 'b', className, ...props }, ref) => (
  <AsBold dir="auto" {...props} ref={ref} className={classNames(css.UsernameName, className)} />
));

type MessageTextBodyProps = {
  preWrap?: boolean;
  /** A body of only emoji: they show large. */
  jumboEmoji?: boolean;
  emote?: boolean;
  notice?: boolean;
  priority?: ComponentProps<typeof Text>['priority'];
};

export const MessageTextBodyRefContext = createContext<RefObject<HTMLDivElement | null> | null>(
  null
);

/** Text block of a message body. */
export const MessageTextBody = as<'div', MessageTextBodyProps>(
  ({ className, preWrap, jumboEmoji, emote, notice, priority = '400', ...props }, ref) => {
    const variant = css.MessageTextBody({ preWrap, jumboEmoji, emote, notice });
    const bodyRef = useObjectRef(ref);
    return (
      <Text
        as="div"
        size="T400"
        priority={priority}
        {...props}
        ref={bodyRef}
        className={classNames(variant, className)}
      >
        <MessageTextBodyRefContext value={bodyRef}>{props.children}</MessageTextBodyRefContext>
      </Text>
    );
  }
);

/** A quoted message line: `username`, the quoted sender, then the quoted text. */
export const ReplyLayout = as<'div', { username?: ReactNode }>(
  ({ username, children, className, ...props }, ref) => (
    <Box
      alignItems="Center"
      className={classNames(css.ReplyLayout, className)}
      {...props}
      ref={ref}
    >
      {username && (
        <Box shrink="No" style={{ maxWidth: '40%', minWidth: 0 }}>
          {username}
        </Box>
      )}
      <Box grow="Yes" basis="No" style={{ minWidth: 0 }}>
        {children}
      </Box>
    </Box>
  )
);
