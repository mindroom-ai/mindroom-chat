import { relative } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import {
  parseSourceFile,
  REPO_ROOT,
  repoFile,
  walkProductionSources,
} from '../../../test/architecture';

const memberName = (member: ts.Expression): string | undefined => {
  if (ts.isPropertyAccessExpression(member)) return member.name.text;
  if (ts.isElementAccessExpression(member) && ts.isStringLiteralLike(member.argumentExpression)) {
    return member.argumentExpression.text;
  }
  return undefined;
};

const startsWebAnimation = (node: ts.Node): boolean => {
  if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return false;
  let callee = node.expression;
  while (
    ts.isParenthesizedExpression(callee) ||
    ts.isNonNullExpression(callee) ||
    ts.isAsExpression(callee) ||
    ts.isSatisfiesExpression(callee) ||
    ts.isTypeAssertionExpression(callee)
  )
    callee = callee.expression;
  const member = memberName(callee);
  if (ts.isCallExpression(node)) return member === 'animate';
  const name = ts.isIdentifier(callee) ? callee.text : member;
  return name === 'Animation' || name === 'KeyframeEffect';
};

it('never starts a Web Animation in production code', () => {
  const calls: string[] = [];
  for (const path of walkProductionSources(repoFile('src'))) {
    const file = parseSourceFile(path);
    const visit = (node: ts.Node) => {
      if (startsWebAnimation(node)) {
        const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
        calls.push(`${relative(REPO_ROOT, path)}:${line + 1}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  expect(calls).toEqual([]);
}, 16_000);
