import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, PRIMARY_PROFILE } from './profiles';

export const linuxProfileDesktopName = (id: string): string =>
  id === PRIMARY_PROFILE ? 'mindroom-chat.desktop' : `mindroom-chat-${id}.desktop`;

const desktopValue = (value: string): string =>
  value
    .replaceAll('\\', '\\\\')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r')
    .replaceAll('\t', '\\t');
const execArg = (arg: string): string =>
  `"${arg.replace(/["`$\\]/g, '\\$&').replaceAll('%', '%%')}"`;

export function createLinuxProfileLauncher(
  id: string,
  dataHome: string,
  profileDir: string,
  [command, args]: [string, string[]]
) {
  const applications = path.join(dataHome, 'applications');
  const desktopName = linuxProfileDesktopName(id);
  const entry = path.join(applications, desktopName);
  const icon = path.join(profileDir, 'profile-dock.png');
  return {
    update(name: string, image: Buffer): void {
      const contents = [
        '[Desktop Entry]',
        'Type=Application',
        'NoDisplay=true',
        `Name=${desktopValue(`MindRoom Chat (${name})`)}`,
        `Exec=${desktopValue([command, ...args].map(execArg).join(' '))}`,
        `Icon=${desktopValue(icon)}`,
        `StartupWMClass=${desktopName.slice(0, -'.desktop'.length)}`,
        '',
      ].join('\n');
      fs.mkdirSync(applications, { recursive: true });
      atomicWrite(icon, image);
      atomicWrite(entry, contents);
    },
    close(): void {
      fs.rmSync(entry, { force: true });
    },
  };
}
