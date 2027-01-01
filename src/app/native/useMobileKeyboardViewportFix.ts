import { useEffect } from 'react';
import { Capacitor, type PluginListenerHandle } from '@capacitor/core';
import { Keyboard } from '@capacitor/keyboard';
import { isTextEditor } from '../lib/textEditor';

const PHONE_THREAD_REPLY = 'data-phone-thread-reply';
const activeReplyPane = '[data-conversation-pane="active"]';
const phoneStageForReply = (pane: Element | null) =>
  pane?.matches(activeReplyPane) ? pane.closest('[data-phone-stage]') : null;
const threadReplyPane = (editor: Element | null) =>
  editor
    ?.closest('[data-editable-name="RoomInput"]:not([data-fork-draft-composer] *)')
    ?.closest('[data-footer-of="thread"]')?.parentElement ?? null;

const APP_HEIGHT = '--app-height';
const APP_VIEWPORT_OFFSET_TOP = '--app-viewport-offset-top';
// iOS 26 can leave visualViewport 24px shorter after keyboard dismissal.
const MIN_KEYBOARD_VIEWPORT_REDUCTION = 48;
const SETTLE_DELAY_MS = 80;

const positiveFinite = (value: number | undefined): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;

/**
 * Some mobile browsers keep the layout viewport full-height while the software
 * keyboard shrinks and pans only the visual viewport.
 *
 * Detect that geometry directly instead of guessing from the browser name.
 * Browsers honoring `interactive-widget=resizes-content` naturally no-op
 * because their layout and visual viewports remain equal.
 *
 * The CSS consumer keeps `#root` in normal flow and applies these values as
 * height plus top margin, avoiding a new fixed-position containing block.
 */
export function useMobileKeyboardViewportFix(): void {
  useEffect(() => {
    const visualViewport = window.visualViewport;
    if (!visualViewport) return undefined;

    const nativePlatform = Capacitor.isNativePlatform();
    const keyboardHandles: PluginListenerHandle[] = [];
    let animationFrameId: number | undefined;
    let settleTimeoutId: number | undefined;
    let keyboardGeometryActive = false;
    let nativeLayoutMode: 'normal' | 'rotation' | 'rest' = 'normal';
    let retainWithoutFocusForQueuedFrame = false;
    let disposed = false;
    let restingHeight = 0;
    let restingWidth = 0;
    let replyPane: Element | null = null;
    let replyPress: number | undefined;

    const markPhoneReply = (pane: Element | null) => {
      const next = phoneStageForReply(pane) ? pane : null;
      if (next === replyPane) return;
      // A pending press belongs to the outgoing pane, even if its release never arrives.
      replyPress = undefined;
      replyPane?.removeAttribute(PHONE_THREAD_REPLY);
      replyPane = next;
      replyPane?.setAttribute(PHONE_THREAD_REPLY, '');
    };

    const clearGeometry = () => {
      keyboardGeometryActive = false;
      document.documentElement.style.removeProperty(APP_HEIGHT);
      document.documentElement.style.removeProperty(APP_VIEWPORT_OFFSET_TOP);
    };

    const syncGeometry = (retainWithoutFocus: boolean) => {
      if (disposed) return;

      const viewportHeight = positiveFinite(window.visualViewport?.height);
      const innerHeight = positiveFinite(window.innerHeight);
      const clientHeight = positiveFinite(document.documentElement.clientHeight);
      const layoutHeight =
        innerHeight !== undefined && clientHeight !== undefined
          ? Math.max(innerHeight, clientHeight)
          : (innerHeight ?? clientHeight);
      const layoutWidth = positiveFinite(document.documentElement.clientWidth);
      const activeElement = document.activeElement;
      const editorFocused = isTextEditor(activeElement);
      const layoutIsPortrait =
        layoutWidth !== undefined && layoutHeight !== undefined && layoutHeight > layoutWidth;

      // Only portrait replies need a baseline. Keep it when the phone turns sideways, even
      // between edits, and don't let stepped keyboard resizes lower it while editing.
      if (
        layoutIsPortrait &&
        (restingWidth === 0 ||
          (!editorFocused && !replyPane) ||
          (layoutWidth === restingWidth && layoutHeight > restingHeight))
      ) {
        restingHeight = layoutHeight;
        restingWidth = layoutWidth;
      }

      const scale = window.visualViewport?.scale ?? 1;
      const unzoomed = Number.isFinite(scale) && Math.abs(scale - 1) < 0.01;
      const layoutStillFullHeight =
        viewportHeight !== undefined &&
        layoutHeight !== undefined &&
        viewportHeight <= layoutHeight - MIN_KEYBOARD_VIEWPORT_REDUCTION;
      // Unzoomed, the visual viewport is as wide as the layout. Right after a rotation iOS Safari
      // reports the layout's new size while the visual viewport still has the old orientation's,
      // keyboard included (874 wide and 20 tall on a phone turned back upright): that height would
      // leave the app a sliver and the screen blank, so the page keeps its height until the
      // visual viewport catches up.
      const viewportWidth = positiveFinite(window.visualViewport?.width);
      const viewportMatchesLayout =
        viewportWidth === undefined ||
        layoutWidth === undefined ||
        Math.abs(viewportWidth - layoutWidth) < 1;

      const atRestingWidth = layoutWidth === restingWidth;
      // A visual-only keyboard can still use the layout's orientation at an unknown width.
      // If both viewports are already shrunk at an unseen width, there is no keyboard signal.
      // Keep the normal chrome rather than guessing from focus or short height alone.
      const portraitAtRest = atRestingWidth || layoutIsPortrait;
      const layoutShrunk =
        atRestingWidth &&
        layoutHeight !== undefined &&
        layoutHeight <= restingHeight - MIN_KEYBOARD_VIEWPORT_REDUCTION;
      const retainReply = retainWithoutFocus || replyPress !== undefined;
      if (
        portraitAtRest &&
        unzoomed &&
        viewportMatchesLayout &&
        nativeLayoutMode !== 'rest' &&
        (layoutShrunk || (nativeLayoutMode === 'normal' && layoutStillFullHeight))
      ) {
        markPhoneReply(
          editorFocused
            ? threadReplyPane(activeElement)
            : retainReply && replyPane?.isConnected
              ? replyPane
              : null
        );
      } else markPhoneReply(null);

      if (nativeLayoutMode !== 'normal') {
        keyboardGeometryActive = false;
        if (layoutHeight !== undefined) {
          document.documentElement.style.setProperty(APP_HEIGHT, `${layoutHeight}px`);
          document.documentElement.style.setProperty(APP_VIEWPORT_OFFSET_TOP, '0px');
        }
        return;
      }

      if (
        !unzoomed ||
        !viewportMatchesLayout ||
        !layoutStillFullHeight ||
        (!editorFocused && (!keyboardGeometryActive || !retainReply)) ||
        viewportHeight === undefined
      ) {
        clearGeometry();
        return;
      }

      const rawOffsetTop = window.visualViewport?.offsetTop;
      const offsetTop =
        typeof rawOffsetTop === 'number' && Number.isFinite(rawOffsetTop) && rawOffsetTop > 0
          ? rawOffsetTop
          : 0;

      keyboardGeometryActive = true;
      document.documentElement.style.setProperty(APP_HEIGHT, `${viewportHeight}px`);
      document.documentElement.style.setProperty(APP_VIEWPORT_OFFSET_TOP, `${offsetTop}px`);
    };

    const scheduleFrame = (retainWithoutFocus: boolean) => {
      if (animationFrameId !== undefined) {
        retainWithoutFocusForQueuedFrame = retainWithoutFocusForQueuedFrame && retainWithoutFocus;
        return;
      }

      retainWithoutFocusForQueuedFrame = retainWithoutFocus;
      animationFrameId = requestAnimationFrame(() => {
        animationFrameId = undefined;
        const shouldRetainWithoutFocus = retainWithoutFocusForQueuedFrame;
        retainWithoutFocusForQueuedFrame = false;
        syncGeometry(shouldRetainWithoutFocus);
      });
    };

    const scheduleSync = () => {
      scheduleFrame(true);

      if (settleTimeoutId !== undefined) {
        window.clearTimeout(settleTimeoutId);
      }
      settleTimeoutId = window.setTimeout(() => {
        settleTimeoutId = undefined;
        scheduleFrame(false);
      }, SETTLE_DELAY_MS);
    };

    // A touch can blur the editor on press, before its click. Keep the short layout during that
    // press, but still restore it immediately when the viewport itself has room again.
    const startReplyPress = (event: PointerEvent) => {
      if (event.target instanceof Node && phoneStageForReply(replyPane)?.contains(event.target)) {
        replyPress ??= event.pointerId;
      }
    };
    const endReplyPress = (event: PointerEvent) => {
      if (replyPress !== event.pointerId) return;
      replyPress = undefined;
      scheduleSync();
    };

    const forceNativeLayoutHeight = () => {
      nativeLayoutMode = 'rest';
      scheduleSync();
    };

    const startNativeKeyboardShow = () => {
      nativeLayoutMode = 'normal';
      scheduleSync();
    };

    const handleFocusIn = () => {
      if (nativePlatform) nativeLayoutMode = 'normal';
      scheduleSync();
    };

    const handleOrientationChange = () => {
      // Rotation alone cannot undo a native dismissal or pageshow reset.
      if (nativePlatform && nativeLayoutMode === 'normal') nativeLayoutMode = 'rotation';
      scheduleSync();
    };
    const handlePageShow = nativePlatform ? forceNativeLayoutHeight : scheduleSync;

    const addKeyboardListener = (promise: Promise<PluginListenerHandle>) => {
      void promise
        .then((handle) => {
          if (disposed) {
            void handle.remove();
            return;
          }
          keyboardHandles.push(handle);
        })
        .catch(() => undefined);
    };

    scheduleSync();

    visualViewport.addEventListener('resize', scheduleSync);
    visualViewport.addEventListener('scroll', scheduleSync);
    window.addEventListener('resize', scheduleSync);
    window.addEventListener('orientationchange', handleOrientationChange);
    window.addEventListener('pageshow', handlePageShow);
    window.addEventListener('focusin', handleFocusIn);
    window.addEventListener('focusout', scheduleSync);
    window.addEventListener('pointerdown', startReplyPress, true);
    window.addEventListener('pointerup', endReplyPress, true);
    window.addEventListener('pointercancel', endReplyPress, true);

    if (nativePlatform && Capacitor.isPluginAvailable('Keyboard')) {
      addKeyboardListener(Keyboard.addListener('keyboardWillShow', startNativeKeyboardShow));
      addKeyboardListener(Keyboard.addListener('keyboardDidShow', startNativeKeyboardShow));
      // Android SystemBars still applies IME bottom padding during keyboardWillHide (animation
      // start), so forcing layout height there would pin --app-height to the shrunk IME height.
      if (Capacitor.getPlatform() === 'ios') {
        addKeyboardListener(Keyboard.addListener('keyboardWillHide', forceNativeLayoutHeight));
      }
      addKeyboardListener(Keyboard.addListener('keyboardDidHide', forceNativeLayoutHeight));
    }

    return () => {
      disposed = true;
      visualViewport.removeEventListener('resize', scheduleSync);
      visualViewport.removeEventListener('scroll', scheduleSync);
      window.removeEventListener('resize', scheduleSync);
      window.removeEventListener('orientationchange', handleOrientationChange);
      window.removeEventListener('pageshow', handlePageShow);
      window.removeEventListener('focusin', handleFocusIn);
      window.removeEventListener('focusout', scheduleSync);
      window.removeEventListener('pointerdown', startReplyPress, true);
      window.removeEventListener('pointerup', endReplyPress, true);
      window.removeEventListener('pointercancel', endReplyPress, true);
      markPhoneReply(null);

      if (animationFrameId !== undefined) cancelAnimationFrame(animationFrameId);
      if (settleTimeoutId !== undefined) window.clearTimeout(settleTimeoutId);
      keyboardHandles.forEach((handle) => {
        void handle.remove();
      });
      clearGeometry();
    };
  }, []);
}
