document.querySelector('meta[name="viewport"]').content +=
  !/AppleWebKit/.test(navigator.userAgent) || /Chrome\//.test(navigator.userAgent)
    ? ', interactive-widget=resizes-content'
    : ', maximum-scale=1';

try {
  // Capacitor's iOS WebView can also report standalone=false and display-mode: browser.
  if (
    navigator.standalone === false &&
    window.location.protocol !== 'capacitor:' &&
    window.Capacitor?.isNativePlatform?.() !== true &&
    !window.matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches
  ) {
    document.documentElement.setAttribute('data-browser-tab', '');
  }
} catch {
  // Keep the safe-area inset if we cannot tell whether browser chrome covers it.
}
