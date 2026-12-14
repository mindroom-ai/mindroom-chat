import { dirname, resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import {
  APP_ROOT,
  appFile,
  appRelativePath,
  parseSourceFile,
  walkProductionSources,
} from './architecture';

const shells = new Set([
  'Modal500.Modal500',
  'ModalLayer.ModalLayer',
  'ActionDialog.ActionDialog',
  'BottomSheet.BottomSheet',
  'kit/FormSheet.FormSheet',
  'glass/GlassPrimitives.Dialog',
  'glass/GlassPrimitives.Modal',
]);
const rawControls = new Set<string>(['Button', 'Input', 'TextArea']);
const modulePath = (file: string) => file.replace(/\.tsx$/, '');
type Finding = 'Button' | 'Input' | 'TextArea' | 'ActionBar';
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

function dialogFindings(sources: ts.SourceFile[]) {
  const modules = new Map(
    sources.map((source) => [modulePath(source.fileName), indexSource(source)])
  );
  const findings = new Map<ts.Node, Finding>();
  const visited = new WeakMap<ts.Node, number>();
  const ui = appFile('ui');
  const scan = (file: ReturnType<typeof indexSource>, node: ts.Node, depth: number) => {
    if ((visited.get(node) ?? -2) >= depth) return;
    visited.set(node, depth);
    const tag = tagOf(node);
    if (tag) {
      const { module, name } = file.bindingOf(tag);
      if (module.startsWith(`${ui}/`) && shells.has(`${module.slice(ui.length + 1)}.${name}`))
        depth = 2;
      if (depth >= 0) {
        if (module === 'folds' && rawControls.has(name)) findings.set(tag, name as Finding);
        const actionBar =
          tag.tagName.getText() === 'footer' ||
          (module === 'folds' &&
            name === 'Box' &&
            (attrIs(tag, 'justifyContent', 'End') || attrIs(tag, 'as', 'footer')));
        if (actionBar && ts.isJsxElement(node)) {
          const actionCount = (child: ts.Node): number => {
            const action = tagOf(child);
            if (action) {
              const binding = file.bindingOf(action);
              return Number(
                action.tagName.getText() === 'button' ||
                  (binding.name === 'Button' && binding.module === 'folds') ||
                  (binding.name === 'KitButton' && binding.module === `${ui}/kit/Button`)
              );
            }
            if (ts.isConditionalExpression(child)) {
              return Math.max(actionCount(child.whenTrue), actionCount(child.whenFalse));
            }
            // Look through fragments and conditional JSX, not through unrelated child controls.
            let count = 0;
            ts.forEachChild(child, (part) => {
              count += actionCount(part);
            });
            return count;
          };
          if (node.children.reduce((count, child) => count + actionCount(child), 0) > 1) {
            findings.set(tag, 'ActionBar');
          }
        }
        // Only JSX-rendered, named components, and at most two hops (shell > content > view).
        // Shared chrome and kit primitives are a boundary, not dialog-specific interiors.
        const target =
          depth > 0 && /^[A-Z]/.test(name) && !module.startsWith(`${ui}/`)
            ? modules.get(module)
            : undefined;
        const component = target?.components.get(name);
        if (target && component) scan(target, component, depth - 1);
      }
    }
    ts.forEachChild(node, (child) => scan(file, child, depth));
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
      import {Content as Interior, PageAction} from './Content';
      export function Mixed() {
        return <><Layout justifyContent="End"><OldButton/><OldButton/></Layout><PageAction/>
          <Shell><Interior/><Layout justifyContent="End"><KitButton/>{show && <KitButton/>}</Layout>
            <footer><SheetActions><KitButton/><KitButton/></SheetActions></footer>
          </Shell>
        </>;
      }
    `
      ),
      probe(
        'Content',
        `
      import {Views} from './Views';
      import {Button as OldButton} from 'folds';
      export const PageAction = () => <OldButton/>;
      export const Content = () => <Views/>;
    `
      ),
      probe(
        'Views',
        `
      import * as Folds from 'folds';
      import {TextArea as LegacyArea} from 'folds';
      export const Views = () => <><Folds.Button/><Folds.Input/><LegacyArea/></>;
    `
      ),
    ])
  ).toEqual({
    'probe/Mixed.tsx': { ActionBar: 1 },
    'probe/Views.tsx': { Button: 1, Input: 1, TextArea: 1 },
  });
});

// Existing dialog interiors, counted per control so removing one also removes its allowance.
const legacy = {
  'account/encryption/NewRecoveryPasswordFields.tsx': { Input: 1 },
  'account/encryption/RecoverySavedStep.tsx': { Button: 2 },
  'account/switcher/AccountSwitcher.tsx': { Button: 5, ActionBar: 1 },
  'account/uia/useAuthenticatedAction.tsx': { Button: 1 },
  'account/verification/DeviceVerificationSetup.tsx': { Button: 2 },
  'activity/ActivityList.tsx': { Button: 4 },
  'agent-audit/AgentActionDetailModal.tsx': { Button: 1 },
  'composer/voice/VoiceRecorderDialog.tsx': { Button: 2, ActionBar: 1 },
  'messages/Message.tsx': { Button: 2, ActionBar: 1 },
  'messages/reminders/RemindMeDialog.tsx': { Button: 1, Input: 1, TextArea: 1 },
  'messages/viewers/ImageViewer.tsx': { Button: 3 },
  'server-admin/CopyInvitation.tsx': { Button: 1 },
  'server-admin/InviteDialog.tsx': { Button: 3, TextArea: 1, ActionBar: 1 },
  'settings/SettingsSearch.tsx': { Input: 1 },
  'shell/AppErrorBoundary.tsx': { Button: 1 },
  'shell/ClientRoot.tsx': { Button: 5 },
  'shell/ConfigConfig.tsx': { Button: 1 },
  'shell/SpecVersions.tsx': { Button: 3 },
  'threads/ThreadActionsMenu.tsx': { Button: 1 },
  'threads/overview/ResolveOldThreadsDialog.tsx': { Button: 4, ActionBar: 1 },
  'timeline/jump-to-time/JumpToTime.tsx': { Button: 1 },
  'tour/TourDialog.tsx': { Button: 4 },
};

it('ratchets legacy Quiet Glass dialog controls and action bars', () => {
  const files = walkProductionSources(APP_ROOT).filter((file) => file.endsWith('.tsx'));
  expect(
    dialogFindings(files.map(parseSourceFile)),
    'Use the Quiet Glass kit and SheetActions (docs/design/components.md). Remove legacy entries when migrated.'
  ).toEqual(legacy);
}, 15000);
