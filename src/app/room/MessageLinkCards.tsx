import {
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { AttachmentDockContext } from '../messages/viewers/attachmentDock';
import { FocusTrap } from 'focus-trap-react';
import { config, toRem } from 'folds';
import { ErrorBoundary } from 'react-error-boundary';
import { reportBoundaryError } from '../bug-reports/error-reporting/errorReporting';
import { useOptionalMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { OWNS_FOCUS_ATTRIBUTE, tabbablesOf, tabFromCardToOpener } from '../lib/overlayFocus';
import { useMessageLinkMatcher, type MessageLinkCard } from '../plugins/messageLinks';
import { isPluginEnabled, usePluginClientConfig } from '../plugins/pluginConfig';
import { pluginFailure } from '../plugins/pluginFailure';
import { registeredPlugins, type RegisteredPlugin } from '../plugins/registry';
import { PluginPanelControlsContext } from '../plugins/sidePanels';
import { linkTextMisleads } from '../rich-text/linkDestination';
import { MessageLinkCardContext, MessageLinkHostContext } from '../rich-text/messageLinkCards';
import { documentIsRightToLeft, PopOut } from '../ui/directional';
import { Menu } from '../ui/glass/GlassPrimitives';
import { floatingCardSurface } from '../ui/glass/Surface.css';
import { resolveThreadPeek, ThreadPeek, type ThreadPeekTarget } from './ThreadPeek';
import * as peekCss from './ThreadPeek.css';

/** How long a mouse rests on a link, or the keyboard's focus, before its hover card shows. */
export const HOVER_CARD_DELAY_MS = 150;

const FINE_POINTER = '(hover: hover) and (pointer: fine)';
const HOVER_CARD_STYLE = { maxWidth: toRem(320), padding: config.space.S300 };

type Source = { link: HTMLAnchorElement; href: string };
type Shown = Source & { card: MessageLinkCard };
type HoverSource = Source & { card?: MessageLinkCard };
type Hovered = (Shown | (Source & { target: ThreadPeekTarget })) & { roomId: string };

const threadPlacement = (link: HTMLAnchorElement, rect: DOMRect) => {
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const rtl = documentIsRightToLeft();
  const { innerWidth, innerHeight } = window;
  const gap = 8;
  const minSide = peekCss.widthRem * rem + gap + rem;
  const above = rect.top;
  const below = innerHeight - rect.bottom;
  const table = link.closest('table')?.getBoundingClientRect();
  const horizontal =
    table && Math.max(innerWidth - table.right, table.left) >= minSide ? table : rect;
  const right = innerWidth - horizontal.right;
  const left = horizontal.left;
  const side = Math.max(right, left) >= minSide;
  const openRight = rtl ? left < minSide : right >= minSide;
  const cap = peekCss.maxHeightRem * rem;
  const maxBlockSize = Math.min(cap, (side ? innerHeight : Math.max(above, below)) - gap - rem);
  // Reserve space in the placement calculation, not in the card. Incoming frames cannot shift
  // its top on the side of a link, even at the foot of the viewport.
  const anchor = side
    ? new DOMRect(
        horizontal.x,
        Math.min(rect.y, innerHeight - maxBlockSize - rem),
        horizontal.width,
        rect.height
      )
    : rect;
  return {
    anchor,
    gap,
    maxBlockSize,
    position: side ? (openRight !== rtl ? 'Right' : 'Left') : above > below ? 'Top' : 'Bottom',
  } as const;
};

// One preview at a time over every host of the page, such as a thread's inside the room's.
let hideActive: (() => void) | undefined;

/** Adds or removes `id` among the ids that describe `link`, keeping the others. */
const describe = (link: Element, id: string, on: boolean) => {
  const ids = (link.getAttribute('aria-describedby') ?? '').split(' ').filter((o) => o && o !== id);
  if (on) ids.push(id);
  if (ids.length > 0) link.setAttribute('aria-describedby', ids.join(' '));
  else link.removeAttribute('aria-describedby');
};

const restoreHoverFocus = (link: HTMLAnchorElement, surface: Element | null) => {
  if (surface?.contains(document.activeElement) && link.isConnected && !link.closest('[inert]')) {
    link.focus({ preventScroll: true });
  }
};

const reportFailure = (tag: string, thrown: unknown, componentStack?: string | null) => {
  // eslint-disable-next-line no-console
  console.error(`[plugin ${tag}] failed to render its message link card`, thrown);
  reportBoundaryError(pluginFailure(tag, thrown), componentStack);
};

/** The request a link's panel opens with, or undefined when `request` throws, which is logged. */
const requestOf = (
  tag: string,
  panel: NonNullable<MessageLinkCard['sidePanel']>,
  href: string
): { request: unknown } | undefined => {
  try {
    return { request: panel.request(new URL(href)) };
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error(`[plugin ${tag}] its message link's request failed`, error);
    return undefined;
  }
};

/**
 * Shows the card of a client plugin for a link a plain click takes in a room's messages, in a
 * pop-out at the link (docs/client-plugins.md "Message links"). One card shows at a time: another
 * link's card takes its place, and a switch to another room closes it. A card that throws closes
 * and is reported under its plugin's tag. Closing returns focus to the link, if it is still there.
 * Off a phone and in a room's page, a link whose plugin names a side panel opens that panel
 * instead; while the panel already shows its request, the click follows the link. Either way the
 * card that shows closes.
 * A link whose plugin has a hover card shows it while a mouse rests on it or the keyboard's focus
 * is on it, in place of its title; the click card wins over it. An interactive preview also
 * takes focus and the pointer, with a short grace period to cross between it and the link.
 */
export function MessageLinkCards({
  roomId,
  children,
  plugins = registeredPlugins,
}: {
  roomId: string;
  children: ReactNode;
  plugins?: readonly RegisteredPlugin[];
}) {
  const mx = useOptionalMatrixClient();
  const clientConfig = usePluginClientConfig();
  const match = useMessageLinkMatcher(plugins, clientConfig);
  const [shown, setShown] = useState<Shown>();
  const focusOnClose = useRef<HTMLAnchorElement>(undefined);
  const [hovered, setHovered] = useState<Hovered>();
  const hideHover = useRef<(dismiss?: boolean) => void>(undefined);
  const interactiveSurface = useRef<HTMLDivElement | null>(null);
  const closeHover = useCallback(() => hideHover.current?.(true), []);
  const hoverId = useId();
  const [, relayout] = useReducer((count: number) => count + 1, 0);
  const hoverCards =
    !!mx ||
    plugins.some(
      (plugin) =>
        isPluginEnabled(clientConfig, plugin.id) &&
        plugin.messageLinks.some((link) => link.hoverCard)
    );
  const panelControls = useContext(PluginPanelControlsContext);
  // Read in the click, so `show` keeps its identity as the room's panels change.
  const panels = useLatestRef({
    controls: panelControls,
    phone: useScreenSizeContext() === ScreenSize.Mobile,
  });
  const latest = useLatestRef({ roomId, shown });

  useEffect(() => setShown(undefined), [roomId]);
  useEffect(
    () => setShown((current) => (current && match(current.href) ? current : undefined)),
    [match]
  );
  useEffect(() => hideHover.current?.(), [roomId, shown, panelControls?.shown]);

  useEffect(() => {
    if (!hoverCards) return undefined;
    const fine = window.matchMedia?.(FINE_POINTER);
    let source: (HoverSource & { title: string | null }) | undefined;
    // A link whose card a press or Escape hid keeps it hidden until the pointer leaves it.
    let dismissed: Element | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    let point = { x: 0, y: 0 };
    const inCard = (target: EventTarget | null) =>
      target instanceof Node && interactiveSurface.current?.contains(target);
    const inPreview = (target: EventTarget | null) =>
      target instanceof Node && (source?.link.contains(target) || inCard(target));
    // The part of this row between the opener and a card beside the table, including the gap.
    const inTableTransit = ({ clientX: x, clientY: y }: PointerEvent) => {
      const link = source?.link;
      const surface = interactiveSurface.current;
      if (!link || !surface || source?.card) return false;
      const row = link.closest('tr')?.getBoundingClientRect();
      if (!row || y < row.top || y >= row.bottom) return false;
      const card = surface.getBoundingClientRect();
      const opener = link.getBoundingClientRect();
      return (
        (card.left >= row.right && x >= opener.right && x <= card.left) ||
        (card.right <= row.left && x <= opener.left && x >= card.right)
      );
    };
    const cancelClose = () => {
      clearTimeout(closeTimer);
      closeTimer = undefined;
    };
    const leave = () => {
      if (!closeTimer && !inCard(document.activeElement))
        closeTimer = setTimeout(hide, HOVER_CARD_DELAY_MS);
    };
    const cardOf = (target: EventTarget | null | undefined): HoverSource | undefined => {
      const found = target instanceof Element ? target.closest('a[data-message-link]') : null;
      const at = found?.getAttribute('href');
      if (!(found instanceof HTMLAnchorElement) || !at || !found.isConnected) return undefined;
      // A link of a nested host's messages is that host's.
      if (found.getAttribute('data-message-link') !== hoverId) return undefined;
      if (linkTextMisleads(found.textContent ?? '', at)) return undefined;
      if (mx && found.hasAttribute('data-mention-event-id')) return { link: found, href: at };
      const card = match(at);
      return card?.hoverCard ? { link: found, href: at, card } : undefined;
    };
    // An edit can change the link's address or make its text mislead; a removal takes it away.
    const changes = new MutationObserver((records) => {
      if (!source) return;
      const { link, href } = source;
      if (link.isConnected && !records.some(({ target }) => link.contains(target))) return;
      if (cardOf(link)?.href !== href) hide();
    });
    const press = (event: Event) => {
      if (inCard(event.target)) return;
      dismissed = source?.link;
      hide();
    };
    const onScroll = (event: Event) => {
      if (!inCard(event.target)) hide();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const surface = interactiveSurface.current;
      const link = source?.link;
      if (surface && event.defaultPrevented) return;
      if (event.key === 'Escape') {
        if (surface && source && !source.card) {
          // Even a mouse-opened peek owns its dismissal. Escape reaching the window marks the
          // source conversation read, including when the composer handles the key first.
          event.preventDefault();
          event.stopPropagation();
        } else if (surface && inPreview(event.target)) event.preventDefault();
        hide(true);
      } else if (surface && link && event.key === 'Tab' && inPreview(event.target)) {
        // The PopOut is portaled. Enter at its first control and leave at the link's tab stop.
        const controls = tabbablesOf(surface);
        if (event.target === link && !event.shiftKey) {
          event.preventDefault();
          (controls[0] ?? surface).focus({ preventScroll: true });
        } else if (
          event.target === (event.shiftKey ? controls[0] : controls.at(-1)) ||
          (event.target === surface && (event.shiftKey || !controls.length))
        ) {
          tabFromCardToOpener(event, link);
        }
      }
    };
    const hide = (dismiss = false) => {
      if (!source) return;
      const { link, title } = source;
      if (dismiss) dismissed = link;
      clearTimeout(timer);
      timer = undefined;
      cancelClose();
      changes.disconnect();
      document.removeEventListener('pointerdown', press, true);
      document.removeEventListener('click', press, true);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
      window.visualViewport?.removeEventListener('resize', onResize);
      if (title !== null && !link.hasAttribute('title')) link.setAttribute('title', title);
      restoreHoverFocus(link, interactiveSurface.current);
      source = undefined;
      if (hideActive === hide) hideActive = undefined;
      setHovered(undefined);
    };
    const onResize = () => hide();
    const arm = (found: HoverSource, still: () => boolean) => {
      const { link } = found;
      if (link !== source?.link) {
        hideActive?.();
        hideActive = hide;
        source = { ...found, title: link.getAttribute('title') };
        link.removeAttribute('title');
        changes.observe(document.body, { subtree: true, childList: true, characterData: true });
        changes.observe(link, { attributes: true, attributeFilter: ['href', 'data-message-link'] });
        // A press or click outside an interactive card hides it, also Enter on a link.
        document.addEventListener('pointerdown', press, true);
        document.addEventListener('click', press, true);
        document.addEventListener('keydown', onKeyDown);
        window.addEventListener('scroll', onScroll, { capture: true, passive: true });
      } else if (!timer) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        const now = cardOf(source?.link);
        if (!now || now.href !== source?.href || !still() || latest.current.shown) return hide();
        const from = latest.current.roomId;
        if (now.card) return setHovered({ ...now, card: now.card, roomId: from });
        const target = mx && resolveThreadPeek(mx, now.href);
        if (!target) return hide();
        window.addEventListener('resize', onResize);
        window.visualViewport?.addEventListener('resize', onResize);
        return setHovered({ ...now, target, roomId: from });
      }, HOVER_CARD_DELAY_MS);
    };
    const underPointer = (target: Element) =>
      typeof document.elementFromPoint !== 'function' ||
      cardOf(document.elementFromPoint(point.x, point.y))?.link === target;
    const byMouse = () => fine?.matches === true;
    const onMove = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse') return;
      point = { x: event.clientX, y: event.clientY };
      if (inCard(event.target)) return cancelClose();
      if (inCard(document.activeElement)) return;
      const found = byMouse() ? cardOf(event.target) : undefined;
      if (found && found.link === dismissed) return;
      dismissed = undefined;
      if (!found && inTableTransit(event)) return cancelClose();
      if (!found) return interactiveSurface.current ? leave() : hide();
      cancelClose();
      return arm(found, () => byMouse() && underPointer(found.link));
    };
    // The pointer left the link or card, possibly for another window (an iframe too).
    const onOut = (event: PointerEvent) => {
      // A hovering pen passing by keeps a card the keyboard opened.
      if (event.pointerType !== 'mouse') return;
      const to = event.relatedTarget;
      if (interactiveSurface.current) {
        if (inPreview(to) || (to instanceof Node && inTableTransit(event))) cancelClose();
        else if (!to || inPreview(event.target)) leave();
        return;
      }
      const left = source?.link ?? dismissed;
      if (to instanceof Node && !(left?.contains(event.target as Node) && !left.contains(to))) {
        return;
      }
      dismissed = undefined;
      hide();
    };
    const onFocusIn = (event: FocusEvent) => {
      if (interactiveSurface.current) {
        if (inPreview(event.target)) return cancelClose();
        hide();
      }
      const found = cardOf(event.target);
      if (found?.link.matches(':focus-visible')) {
        arm(found, () => document.activeElement === found.link);
      }
    };
    const onFocusOut = (event: FocusEvent) => {
      // Let focusin handle interactive cards. WebKit may blur a link without focusing a clicked
      // button in the card, and closing here would remove that button before its click.
      if (event.target === source?.link && !interactiveSurface.current) hide();
    };
    const listeners: [string, EventListener][] = [
      ['pointermove', onMove as EventListener],
      ['pointerout', onOut as EventListener],
      ['focusin', onFocusIn as EventListener],
      ['focusout', onFocusOut as EventListener],
    ];
    for (const [type, listener] of listeners) document.addEventListener(type, listener);
    hideHover.current = hide;
    return () => {
      hide();
      hideHover.current = undefined;
      for (const [type, listener] of listeners) document.removeEventListener(type, listener);
    };
  }, [hoverCards, match, latest, hoverId, mx]);

  const show = useCallback(
    (link: HTMLAnchorElement, href: string) => {
      const card = match(href);
      if (!card) return false;
      hideActive?.();
      const { controls, phone } = panels.current;
      const panel = card.sidePanel;
      // On a phone the panel would cover the room, so the card shows there.
      const asked = panel && controls && !phone ? requestOf(card.tag, panel, href) : undefined;
      if (panel && controls && asked) {
        setShown(undefined);
        // A second click on the link the panel shows opens it, as message links open: a new tab.
        if (controls.showsRequest(panel.id, asked.request)) return false;
        controls.open(panel.id, asked.request);
        return true;
      }
      setShown({ link, href, card });
      return true;
    },
    [match, panels]
  );

  const close = useCallback(() => {
    const link = latest.current.shown?.link;
    if (!link) return;
    focusOnClose.current = link;
    setShown(undefined);
  }, [latest]);

  // Restore once after the trap is gone and any covering panel has made the link inert.
  useEffect(() => {
    const link = focusOnClose.current;
    focusOnClose.current = undefined;
    if (!shown && link?.isConnected && !link.closest('[inert]'))
      link.focus({ preventScroll: true });
  }, [shown]);

  const content = useMemo(() => {
    if (!shown) return undefined;
    const { href, card } = shown;
    return (
      <FocusTrap
        focusTrapOptions={{
          initialFocus: false,
          // close() returns focus to the link; the trap's own target may be another element, as a
          // click does not focus a link in WebKit.
          returnFocusOnDeactivate: false,
          clickOutsideDeactivates: true,
          escapeDeactivates: true,
          onDeactivate: close,
        }}
      >
        <Menu className={floatingCardSurface}>
          <ErrorBoundary
            key={href}
            fallback={null}
            onError={(thrown: unknown, info) => {
              reportFailure(card.tag, thrown, info.componentStack);
              close();
            }}
          >
            <Suspense fallback={null}>
              <card.Component href={href} roomId={roomId} close={close} />
            </Suspense>
          </ErrorBoundary>
        </Menu>
      </FocusTrap>
    );
  }, [shown, roomId, close]);

  // A preview belongs to the room it was hovered in: it never renders with another room's ID.
  const visible = hovered?.roomId === roomId ? hovered : undefined;
  const thread = visible && 'target' in visible ? visible.target : undefined;
  const plugin = visible && 'card' in visible ? visible.card : undefined;
  const interactive = !!thread || plugin?.hoverCardInteractive;
  const hoverAnchor = visible?.link.getBoundingClientRect();
  const placement =
    visible && hoverAnchor && thread ? threadPlacement(visible.link, hoverAnchor) : undefined;
  const maxBlockSize = placement?.maxBlockSize;
  const hoverContent = useMemo(() => {
    const HoverCard = plugin?.hoverCard;
    if (!visible || (!thread && !HoverCard)) return undefined;
    let resize: ResizeObserver | undefined;
    // Once the card loads, wire up its surface and reposition as its data grows it.
    const surface = (element: HTMLDivElement | null) => {
      if (interactive) {
        // React detaches the surface before an error boundary can call hide().
        if (!element) restoreHoverFocus(visible.link, interactiveSurface.current);
        interactiveSurface.current = element;
      } else describe(visible.link, hoverId, !!element);
      if (thread) {
        if (element) {
          visible.link.setAttribute('aria-controls', hoverId);
          visible.link.setAttribute('aria-expanded', 'true');
        } else {
          visible.link.removeAttribute('aria-controls');
          visible.link.removeAttribute('aria-expanded');
        }
        return;
      }
      resize?.disconnect();
      if (!element || typeof ResizeObserver === 'undefined') return;
      resize = new ResizeObserver(() => relayout());
      resize.observe(element);
    };
    return (
      <ErrorBoundary
        key={visible.href}
        fallback={null}
        onError={(thrown: unknown, info) => {
          if (plugin) reportFailure(plugin.tag, thrown, info.componentStack);
          else reportBoundaryError(thrown, info.componentStack);
          hideHover.current?.();
        }}
      >
        <Suspense fallback={null}>
          <Menu
            ref={surface}
            id={hoverId}
            className={thread ? `${floatingCardSurface} ${peekCss.Surface}` : floatingCardSurface}
            role={interactive ? 'dialog' : 'tooltip'}
            aria-labelledby={thread ? `${hoverId}-title` : undefined}
            aria-label={
              interactive && !thread ? visible.link.textContent?.trim() || visible.href : undefined
            }
            tabIndex={interactive ? -1 : undefined}
            style={
              thread
                ? { maxBlockSize }
                : interactive
                  ? { ...HOVER_CARD_STYLE, pointerEvents: 'auto' }
                  : HOVER_CARD_STYLE
            }
          >
            {thread ? (
              <MessageLinkCardContext value={undefined}>
                <MessageLinkHostContext value={undefined}>
                  <ThreadPeek {...thread} titleId={`${hoverId}-title`} close={closeHover} />
                </MessageLinkHostContext>
              </MessageLinkCardContext>
            ) : (
              HoverCard && (
                <HoverCard href={visible.href} roomId={visible.roomId} close={closeHover} />
              )
            )}
          </Menu>
        </Suspense>
      </ErrorBoundary>
    );
  }, [visible, hoverId, interactive, closeHover, maxBlockSize, plugin, thread]);

  const anchor = shown?.link.getBoundingClientRect();
  return (
    <MessageLinkCardContext value={show}>
      <MessageLinkHostContext value={hoverCards ? hoverId : undefined}>
        {children}
      </MessageLinkHostContext>
      <AttachmentDockContext value={undefined}>
        <PopOut
          anchor={anchor}
          position={anchor && anchor.top > window.innerHeight / 2 ? 'Top' : 'Bottom'}
          align="Start"
          offset={4}
          content={content}
        />
        {hoverContent && hoverAnchor && (
          <PopOut
            anchor={placement?.anchor ?? hoverAnchor}
            position={
              placement?.position ?? (hoverAnchor.top > window.innerHeight / 2 ? 'Top' : 'Bottom')
            }
            align="Start"
            offset={placement?.gap ?? 4}
            style={{ pointerEvents: 'none' }}
            {...(interactive && { [OWNS_FOCUS_ATTRIBUTE]: '' })}
            content={hoverContent}
          />
        )}
      </AttachmentDockContext>
    </MessageLinkCardContext>
  );
}
