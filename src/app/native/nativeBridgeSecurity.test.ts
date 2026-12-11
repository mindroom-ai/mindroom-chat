import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import capacitorConfig from '../../../capacitor.config';

const nativeSource = (path: string) =>
  readFileSync(new URL(`../../../node_modules/@capacitor/${path}`, import.meta.url), 'utf8');

describe('installed native bridge security contract', () => {
  it('keeps the DisplayFeatures polyfill disabled in the shipping config', () => {
    expect(capacitorConfig.displayFeatures?.polyfill).toBe(false);
  });

  it('rejects plugin and Cordova messages outside the trusted main frame before reading JavaScript data', () => {
    const source = nativeSource('ios/Sources/Capacitor/WebViewDelegationHandler.swift');
    expect(source).toMatch(
      /didReceive message: WKScriptMessage\) \{\s*guard message\.frameInfo\.isMainFrame, isTrusted\(message\.frameInfo\.securityOrigin\) else \{/
    );
  });

  it('suppresses subframe prompts and only answers native cookie prompts when enabled in a trusted main frame', () => {
    const source = nativeSource('ios/Sources/Capacitor/WebViewDelegationHandler.swift');
    expect(source).toMatch(
      /completionHandler: @escaping \(String\?\) -> Void\) \{\s*(?:\/\/[^\n]*\n\s*)*guard frame\.isMainFrame else \{\s*completionHandler\(nil\)\s*return\s*\}/
    );
    expect(source).toContain('if answersCookiePrompt(from: frame),');
    expect(source).toContain(
      'frame.isMainFrame && isTrusted(frame.securityOrigin) && bridge?.config.getPluginConfig("CapacitorCookies").isPatchEnabled() == true'
    );
  });

  it('injects every iOS bridge script only into the main frame', () => {
    const scripts = [
      ...nativeSource('ios/Sources/Capacitor/JSExport.swift').matchAll(/WKUserScript\([^\n]+/g),
    ];
    expect(scripts.length).toBeGreaterThan(0);
    scripts.forEach(([script]) => expect(script).toContain('forMainFrameOnly: true'));
  });

  it('does not fall back to Android interfaces that cannot identify their caller frame', () => {
    const source = nativeSource(
      'android/capacitor/src/main/java/com/getcapacitor/MessageHandler.java'
    );
    expect(source).toContain('if (isMainFrame)');
    expect(source).not.toContain('addJavascriptInterface');
    ['CapacitorCookies', 'CapacitorHttp', 'SystemBars'].forEach((plugin) => {
      expect(
        nativeSource(`android/capacitor/src/main/java/com/getcapacitor/plugin/${plugin}.java`)
      ).not.toContain('addJavascriptInterface');
    });
    // SystemBars applies viewport insets from a native main-document event, not a JS interface.
    expect(
      nativeSource('android/capacitor/src/main/java/com/getcapacitor/plugin/SystemBars.java')
    ).toContain('public void onPageCommitVisible(WebView view, String url)');
  });
});
