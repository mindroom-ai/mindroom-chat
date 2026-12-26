import {
  type ComponentProps,
  type DragEvent,
  type MouseEvent,
  useContext,
  useRef,
  useState,
} from 'react';
import { isMindroomUiHref, isRecognizedDestinationHttpHref } from '../destinations/destinationUrl';
import { copyToClipboard } from '../lib/dom';
import {
  OpenDestinationLinkContext,
  MessageDestinationSourceContext,
} from './messageDestinationLinks';
import { isDesktopApp } from '../lib/nativeShell';
import { ExternalLinkDialog } from './ExternalLinkDialog';
import { MessageLink } from './MessageLink';
import { linkTextMisleads } from './linkDestination';
import { MessageLinkCardContext, MessageLinkHostContext } from './messageLinkCards';

/**
 * A message link that names its real address on hover (its title, whatever the message's HTML
 * says) and, when its visible text reads as an address on another site, shows where it really
 * goes and opens only on a second confirmation. Every way a page sees of opening it asks: a click
 * (also with a new-tab modifier) or Enter, a middle click, the context menu (the browser's offers
 * to open the link; a long press on Android opens it too), and dragging it to the tab bar.
 */
export function CheckedMessageLink({
  onClick,
  passive,
  ...props
}: ComponentProps<typeof MessageLink> & { passive?: boolean }) {
  const { href } = props;
  const destination = useContext(OpenDestinationLinkContext);
  const source = useContext(MessageDestinationSourceContext);
  const inApp =
    !!href &&
    (isMindroomUiHref(href) || isRecognizedDestinationHttpHref(href, destination?.addressing));
  const [choosing, setChoosing] = useState(false);
  const [asking, setAsking] = useState(false);
  const anchor = useRef<HTMLAnchorElement | null>(null);
  const confirmed = useRef(false);
  const showCard = useContext(MessageLinkCardContext);
  // While a plugin's link has a hover card, its host finds the links by it.
  const host = useContext(MessageLinkHostContext);

  const misleads = (link: HTMLAnchorElement) =>
    !!href && linkTextMisleads(link.textContent ?? '', href);

  const ask = (evt: MouseEvent<HTMLAnchorElement>) => {
    if (!misleads(evt.currentTarget)) return;
    evt.preventDefault();
    // HTML labels can change in rendering. A passive surface still must not follow or ask.
    if (passive) return;
    anchor.current = evt.currentTarget;
    setAsking(true);
  };

  const handleClick = (evt: MouseEvent<HTMLAnchorElement>) => {
    if (inApp && href) {
      const canceled = evt.defaultPrevented;
      evt.preventDefault();
      evt.stopPropagation();
      if (
        canceled ||
        passive ||
        evt.button !== 0 ||
        evt.ctrlKey ||
        evt.metaKey ||
        evt.shiftKey ||
        evt.altKey
      )
        return;
      if (misleads(evt.currentTarget)) setAsking(true);
      else destination?.open(href, source);
      return;
    }
    onClick?.(evt);
    if (evt.defaultPrevented || !href) return;
    if (confirmed.current) {
      confirmed.current = false;
      return;
    }
    ask(evt);
    if (evt.defaultPrevented) return;
    // A plain click on a link a plugin takes shows its card; a click that opens elsewhere follows the link.
    if (evt.button !== 0 || evt.ctrlKey || evt.metaKey || evt.shiftKey || evt.altKey) return;
    if (showCard?.(evt.currentTarget, href)) {
      evt.preventDefault();
      evt.stopPropagation();
    }
  };

  // A middle click opens the link in a new tab.
  const handleAuxClick = (evt: MouseEvent<HTMLAnchorElement>) => {
    if (inApp) {
      evt.preventDefault();
      evt.stopPropagation();
    } else if (evt.button === 1) ask(evt);
  };

  // The question replaces the menu, also a thread card's or a message's own.
  const handleContextMenu = (evt: MouseEvent<HTMLAnchorElement>) => {
    if (inApp) {
      evt.preventDefault();
      evt.stopPropagation();
      if (!passive) {
        setAsking(misleads(evt.currentTarget));
        setChoosing(true);
      }
    } else {
      ask(evt);
      if (evt.defaultPrevented) evt.stopPropagation();
    }
  };

  // A link dropped on the tab bar or the address bar opens there.
  const handleDragStart = (evt: DragEvent<HTMLAnchorElement>) => {
    if (inApp || misleads(evt.currentTarget)) evt.preventDefault();
  };

  const close = () => {
    setAsking(false);
    setChoosing(false);
  };
  const open = () => {
    close();
    if (inApp && href) {
      destination?.open(href, source);
      return;
    }
    if (isDesktopApp()) return;
    // The link itself opens, with its own target and rel, as if clicked without the check.
    confirmed.current = true;
    anchor.current?.click();
  };

  return (
    <>
      <MessageLink
        {...props}
        {...(inApp && { target: undefined, draggable: false, showFavicon: false })}
        data-checked-message-link=""
        data-message-link={host}
        title={href}
        onClick={handleClick}
        onAuxClick={handleAuxClick}
        onContextMenu={handleContextMenu}
        onDragStart={handleDragStart}
      />
      {(asking || choosing) && href && (
        <ExternalLinkDialog
          href={href}
          mismatch={asking}
          inApp={inApp}
          onOpen={open}
          onClose={close}
          onCopy={
            choosing
              ? () => {
                  void copyToClipboard(href);
                  close();
                }
              : undefined
          }
        />
      )}
    </>
  );
}
