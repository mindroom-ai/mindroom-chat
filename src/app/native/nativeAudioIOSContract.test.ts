import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const readIOS = (file: string) =>
  readFileSync(new URL(`../../../ios/App/${file}`, import.meta.url), 'utf8');
const plugin = readIOS('App/MindRoomAudioPlugin.swift');
const speech = readIOS('App/MindRoomSpeechTranscriber.swift');

const section = (source: string, pattern: RegExp) => {
  const content = source.match(pattern)?.[1];
  if (!content) throw new Error(`Missing iOS contract section ${pattern.source}`);
  return content;
};

describe('MindRoomAudio iOS contract', () => {
  it('preserves A2DP output with built-in input and without speaker or hands-free overrides', () => {
    const builtIn = section(plugin, /case \.builtIn:([\s\S]*?)case \.system:/);
    expect(builtIn).toContain(
      'setCategory(.playAndRecord, mode: .default, options: [.allowBluetoothA2DP])'
    );
    expect(builtIn).not.toMatch(/\.allowBluetooth\b|\.allowBluetoothHFP\b|\.defaultToSpeaker\b/);
    expect(builtIn).toMatch(
      /availableInputs\?[\s\S]*?\.builtInMic[\s\S]*?setPreferredInput\(builtIn\)[\s\S]*?setActive\(true\)/
    );
    expect(plugin).toContain('options: [.allowBluetoothHFP, .allowBluetoothA2DP]');
    expect(plugin).toMatch(
      /guard ownsAudioSession else \{ return \}[\s\S]*?setPreferredInput\(nil\)[\s\S]*?setActive\(false, options: \.notifyOthersOnDeactivation\)/
    );
    expect(plugin).toMatch(
      /\[\.newDeviceAvailable, \.oldDeviceUnavailable, \.override\]\.contains\(reason\)/
    );
    expect(plugin).not.toContain('.categoryChange');
  });

  it('gates newer Apple APIs while never requesting a speech authorization prompt', () => {
    expect(plugin).toMatch(
      /if #available\(iOS 17\.0, \*\) \{\s*AVAudioApplication\.requestRecordPermission[\s\S]*?AVAudioSession\.sharedInstance\(\)\.requestRecordPermission/
    );
    expect(plugin).toMatch(/#if canImport\(Speech\)\s*if #available\(iOS 26\.0, \*\)/);
    expect(speech).toMatch(
      /#if canImport\(Speech\)[\s\S]*?@available\(iOS 26\.0, \*\)\s*actor MindRoomSpeechTranscriber/
    );
    expect(plugin + speech).not.toMatch(/SFSpeechRecognizer\s*\.\s*requestAuthorization/);
    expect(readIOS('App/Info.plist')).not.toContain('NSSpeechRecognitionUsageDescription');
  });

  it('invalidates old microphone starts and transcription work when the WebView exits', () => {
    for (const event of [
      'capacitorWebViewNavigationStarted',
      'capacitorWebViewTerminated',
      'willTerminateNotification',
    ]) {
      expect(plugin).toMatch(new RegExp(`${event}[\\s\\S]*?plugin\\.navigationStarted\\(\\)`));
    }
    expect(plugin).toMatch(
      /navigationEpoch \+= 1\s*interruptCapture\(\)\s*transcriptions\.values\.forEach \{ \$0\.cancel\(\) \}/
    );
    expect(plugin).toContain('self.navigationEpoch == epoch, self.pendingStart === call');
  });

  it('registers the plugin and puts both sources in the App group and target', () => {
    expect(readIOS('App/MindRoomBridgeViewController.swift')).toMatch(
      /func capacitorDidLoad\(\)[\s\S]*?registerPluginInstance\(MindRoomAudioPlugin\(\)\)/
    );
    const project = readIOS('App.xcodeproj/project.pbxproj');
    const appGroup = section(project, /\/\* App \*\/ = \{\s*isa = PBXGroup;([\s\S]*?)\n\t\t\};/);
    const appTarget = section(
      project,
      /\/\* App \*\/ = \{\s*isa = PBXNativeTarget;([\s\S]*?)\n\t\t\};/
    );
    const sourcesID = section(appTarget, /([A-F0-9]+) \/\* Sources \*\//);
    const appSources = section(
      project,
      new RegExp(
        `${sourcesID} /\\* Sources \\*/ = \\{\\s*isa = PBXSourcesBuildPhase;([\\s\\S]*?)\\n\\t\\t\\};`
      )
    );
    for (const name of ['MindRoomAudioPlugin.swift', 'MindRoomSpeechTranscriber.swift']) {
      const ref = section(
        project,
        new RegExp(`([A-F0-9]+) /\\* ${name} \\*/ = \\{isa = PBXFileReference;`)
      );
      const build = section(
        project,
        new RegExp(
          `([A-F0-9]+) /\\* ${name} in Sources \\*/ = \\{isa = PBXBuildFile; fileRef = ${ref} `
        )
      );
      expect(appGroup).toContain(`${ref} /* ${name} */`);
      expect(appSources).toContain(`${build} /* ${name} in Sources */`);
    }
  });
});
