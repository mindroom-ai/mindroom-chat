import { dirname, resolve, sep } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import {
  APP_ROOT,
  appFile,
  appRelativePath,
  parseSourceFile,
  readSource,
  walkProductionSources,
} from './architecture';

const shells = new Set(
  [
    'ui/Modal500.Modal500',
    'ui/ModalLayer.ModalLayer',
    'ui/ActionDialog.ActionDialog',
    'ui/BottomSheet.BottomSheet',
    'ui/kit/FormSheet.FormSheet',
    'ui/glass/GlassPrimitives.Dialog',
    'ui/glass/GlassPrimitives.Modal',
    'ui/CreateDialogFrame.CreateDialogFrame',
    'account/verification/SecurityDialog.SecurityDialog',
    'ui/RoomDialogOverlay.RoomDialogFrame',
    'desktop-access/MacAccessPanel.MacAccessPanel',
  ].map(appFile)
);
const rawControls = new Set<string>(['Button', 'Input', 'TextArea']);
const modulePath = (file: string) => file.replace(/\.tsx$/, '');
type Finding = 'Button' | 'NativeButton' | 'Input' | 'TextArea' | 'ActionBar';
type Binding = { module: string; name: string };
type Tag = ts.JsxOpeningElement | ts.JsxSelfClosingElement;
const tagOf = (node: ts.Node): Tag | undefined =>
  ts.isJsxElement(node) ? node.openingElement : ts.isJsxSelfClosingElement(node) ? node : undefined;

function indexSource(source: ts.SourceFile) {
  const imports = new Map<string, Binding>();
  const components = new Map<string, ts.Node>();
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const specifier = statement.moduleSpecifier.text;
      const module = specifier.startsWith('.')
        ? resolve(dirname(source.fileName), specifier)
        : specifier;
      const clause = statement.importClause;
      if (clause?.name) imports.set(clause.name.text, { module, name: 'default' });
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const { name, propertyName } of bindings.elements) {
          imports.set(name.text, { module, name: (propertyName ?? name).text });
        }
      } else if (bindings) imports.set(bindings.name.text, { module, name: '*' });
    } else if (ts.isFunctionDeclaration(statement) && statement.name) {
      components.set(statement.name.text, statement);
    } else if (ts.isVariableStatement(statement)) {
      for (const { name, initializer } of statement.declarationList.declarations) {
        if (ts.isIdentifier(name) && initializer) components.set(name.text, initializer);
      }
    }
  }
  const bindingOf = (tag: Tag): Binding => {
    const name = tag.tagName.getText(source);
    const [object, member] = name.split('.');
    const namespace = imports.get(object ?? '');
    return member && namespace?.name === '*'
      ? { module: namespace.module, name: member }
      : (imports.get(name) ?? { module: modulePath(source.fileName), name });
  };
  return { source, components, bindingOf };
}

const attrIs = (tag: Tag, name: string, value: string) =>
  tag.attributes.properties.some((attr) => {
    if (!ts.isJsxAttribute(attr) || attr.name.getText() !== name || !attr.initializer) return false;
    const literal = ts.isJsxExpression(attr.initializer)
      ? attr.initializer.expression
      : attr.initializer;
    return literal !== undefined && ts.isStringLiteral(literal) && literal.text === value;
  });

const uiPrefix = `${appFile('ui')}${sep}`;
const kitButton = appFile('ui/kit/Button');

function actionCount(node: ts.Node, bindingOf: (tag: Tag) => Binding): number {
  const tag = tagOf(node);
  if (tag) {
    const { name, module } = bindingOf(tag);
    return Number(
      tag.tagName.getText() === 'button' ||
        (name === 'Button' && module === 'folds') ||
        (name === 'KitButton' && module === kitButton)
    );
  }
  if (ts.isConditionalExpression(node)) {
    return Math.max(actionCount(node.whenTrue, bindingOf), actionCount(node.whenFalse, bindingOf));
  }
  // Look through fragments and conditional JSX, not through unrelated child controls.
  let count = 0;
  ts.forEachChild(node, (part) => {
    count += actionCount(part, bindingOf);
  });
  return count;
}

function dialogFindings(sources: ts.SourceFile[]) {
  const modules = new Map(
    sources.map((source) => [modulePath(source.fileName), indexSource(source)])
  );
  const findings = new Map<ts.Node, Finding>();
  const visited = new WeakMap<ts.Node, number>();
  const scan = (file: ReturnType<typeof indexSource>, node: ts.Node, hopsLeft: number) => {
    const previousHops = visited.get(node);
    if (previousHops !== undefined && previousHops >= hopsLeft) return;
    visited.set(node, hopsLeft);
    const tag = tagOf(node);
    if (tag) {
      const { module, name } = file.bindingOf(tag);
      const shell = shells.has(`${module}.${name}`);
      if (shell) hopsLeft = 2;
      if (hopsLeft >= 0) {
        if (module === 'folds' && rawControls.has(name)) findings.set(tag, name as Finding);
        if (tag.tagName.getText() === 'button') findings.set(tag, 'NativeButton');
        const actionBar =
          tag.tagName.getText() === 'footer' ||
          (module === 'folds' &&
            name === 'Box' &&
            (attrIs(tag, 'justifyContent', 'End') || attrIs(tag, 'as', 'footer')));
        if (
          actionBar &&
          ts.isJsxElement(node) &&
          node.children.reduce((count, child) => count + actionCount(child, file.bindingOf), 0) > 1
        ) {
          findings.set(tag, 'ActionBar');
        }
        // After shell > content > view, follow only same-file JSX helpers, not more imports.
        // Shells and shared UI stay opaque.
        const sameFile = module === modulePath(file.source.fileName);
        const target =
          (hopsLeft > 0 || sameFile) &&
          !shell &&
          /^[A-Z]/.test(name) &&
          !module.startsWith(uiPrefix)
            ? modules.get(module)
            : undefined;
        const component = target?.components.get(name);
        if (target && component) scan(target, component, Math.max(0, hopsLeft - 1));
      }
    }
    ts.forEachChild(node, (child) => scan(file, child, hopsLeft));
  };
  for (const file of modules.values()) scan(file, file.source, -1);
  const counts: Record<string, Partial<Record<Finding, number>>> = {};
  for (const [node, problem] of findings) {
    const file = (counts[appRelativePath(node.getSourceFile().fileName)] ??= {});
    file[problem] = (file[problem] ?? 0) + 1;
  }
  return counts;
}

it('checks dialog interiors without ratcheting unrelated buttons on mixed pages', () => {
  const probe = (name: string, source: string) =>
    ts.createSourceFile(
      appFile(`probe/${name}.tsx`),
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX
    );
  expect(
    dialogFindings([
      probe(
        'Mixed',
        `
      import {Modal500 as Shell} from '../ui/Modal500';
      import {Box as Layout, Button as OldButton} from 'folds';
      import {KitButton} from '../ui/kit/Button';
      import {SheetActions} from '../ui/kit/PropertyList';
      import {Content as Interior} from './Content';
      import {PageAction} from './PageAction';
      export function Mixed() {
        return <><Layout justifyContent="End"><OldButton/><OldButton/></Layout><button/><PageAction/>
          <Shell><Interior/><Layout justifyContent="End"><KitButton/>{show && <KitButton/>}</Layout>
            <footer><SheetActions><KitButton/><KitButton/></SheetActions></footer><button/>
          </Shell>
        </>;
      }
    `
      ),
      probe(
        'Content',
        `
      import {Views} from './Views';
      export const Content = () => <Views/>;
    `
      ),
      probe(
        'Views',
        `
      import * as Folds from 'folds';
      import {TextArea as LegacyArea} from 'folds';
      import {PageAction} from './PageAction';
      const Action = () => <Folds.Button/>;
      export const Views = () => <><Action/><Folds.Input/><LegacyArea/><PageAction/></>;
    `
      ),
      probe(
        'PageAction',
        `
      import {Button as OldButton} from 'folds';
      export const PageAction = () => <><OldButton/><button/></>;
    `
      ),
    ])
  ).toEqual({
    'probe/Mixed.tsx': { ActionBar: 1, NativeButton: 1 },
    'probe/Views.tsx': { Button: 1, Input: 1, TextArea: 1 },
  });
});

it('reaches the incoming Mac pairing body from its dialog shell', () => {
  const file = 'desktop-access/IncomingPairInviteModalDialog.tsx';
  const path = appFile(file);
  const bodyProbe = readSource(path).replace(
    '{fullAccessDisclosure(dt, agentName)}',
    '<LegacyButton />{fullAccessDisclosure(dt, agentName)}'
  );
  const source = ts.createSourceFile(
    path,
    `import { Button as LegacyButton } from 'folds';\n${bodyProbe}`,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );

  expect(dialogFindings([source])).toEqual({ [file]: { Button: 1 } });
});

// Existing dialog interiors, counted per control so removing one also removes its allowance.
const legacy = {
  'account/encryption/NewRecoveryPasswordFields.tsx': { Input: 1 },
  'account/encryption/RecoveryDialogRenderer.tsx': { Button: 1 },
  'account/encryption/RecoverySavedStep.tsx': { Button: 2 },
  'account/encryption/RecoveryUnlock.tsx': { Button: 3 },
  'account/encryption/RecoveryUnlockDialog.tsx': { Button: 3 },
  'account/switcher/AccountSwitcher.tsx': { Button: 5, ActionBar: 1 },
  'account/uia/useAuthenticatedAction.tsx': { Button: 1 },
  'account/verification/DeviceVerificationSetup.tsx': { Button: 2 },
  'account/verification/ResetVerificationDialog.tsx': { Button: 1 },
  'account/verification/VerificationRequestDialog.tsx': { Button: 7 },
  'activity/ActivityList.tsx': { Button: 4 },
  'agent-audit/AgentActionDetailModal.tsx': { Button: 1 },
  'command-palette/CommandPalette.tsx': { NativeButton: 2 },
  'composer/voice/VoiceRecorderDialog.tsx': { Button: 2, ActionBar: 1 },
  'desktop-profiles/ProfilesDialog.tsx': { NativeButton: 1 },
  'members/invite/InviteUserPrompt.tsx': { NativeButton: 3 },
  'messages/Message.tsx': { Button: 2, ActionBar: 1 },
  'messages/reminders/RemindMeDialog.tsx': { Button: 1, Input: 1, TextArea: 1 },
  'messages/reply/ReplyDetails.tsx': { NativeButton: 2 },
  'messages/viewers/ImageViewer.tsx': { Button: 3 },
  'rooms/create/CreateRoom.tsx': { Button: 1, Input: 1, TextArea: 1 },
  'rooms/create/CreateRoomAccessSelector.tsx': { NativeButton: 1 },
  'rooms/create/CreateRoomAliasInput.tsx': { Input: 1 },
  'rooms/create/CreateSubRoomDialog.tsx': { Button: 1, Input: 1 },
  'rooms/create/RoomVersionSelector.tsx': { Button: 1 },
  'schedules/ConfirmBar.tsx': { Button: 2 },
  'schedules/RoomSchedulesDialog.tsx': { Button: 3, NativeButton: 3 },
  'server-admin/CopyInvitation.tsx': { Button: 1 },
  'server-admin/InviteDialog.tsx': { Button: 3, TextArea: 1, ActionBar: 1 },
  'settings/SettingsSearch.tsx': { Input: 1 },
  'shell/AppErrorBoundary.tsx': { Button: 1 },
  'shell/ClientRoot.tsx': { Button: 5 },
  'shell/ConfigConfig.tsx': { Button: 1 },
  'shell/SpecVersions.tsx': { Button: 3 },
  'spaces/AddExistingModal.tsx': { Input: 1 },
  'threads/ThreadActionsMenu.tsx': { Button: 1 },
  'threads/overview/ResolveOldThreadsDialog.tsx': { Button: 4, ActionBar: 1, NativeButton: 1 },
  'timeline/jump-to-time/JumpToTime.tsx': { Button: 1 },
  'tour/TourDialog.tsx': { Button: 4 },
  'triggers/RoomTriggerRow.tsx': { Button: 2 },
};

it('ratchets legacy Quiet Glass dialog controls and action bars', () => {
  const files = walkProductionSources(APP_ROOT).filter((file) => file.endsWith('.tsx'));
  expect(
    dialogFindings(files.map(parseSourceFile)),
    'Use the Quiet Glass kit and SheetActions (docs/design/components.md). Remove legacy entries when migrated.'
  ).toEqual(legacy);
}, 15000);
