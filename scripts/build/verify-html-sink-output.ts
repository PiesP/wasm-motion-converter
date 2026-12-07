// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { parse } from '@babel/parser';
import type { Node } from '@babel/types';

import { walkJsAst } from '../../tooling/walk-js-ast.ts';

const htmlSinks = new Set([
  'innerHTML',
  'outerHTML',
  'srcdoc',
  'insertAdjacentHTML',
  'setHTML',
  'setHTMLUnsafe',
  'parseHTMLUnsafe',
  'parseFromString',
  'createContextualFragment',
]);

function staticKey(node: Node, computed = false): string | undefined {
  if (node.type === 'StringLiteral') return node.value;
  if (node.type === 'Identifier' && !computed) return node.name;
  return undefined;
}

export function verifyNoExplicitHtmlSinks(code: string, file: string): void {
  const ast = parse(code, { sourceType: 'module', sourceFilename: file });
  function reject(name: string | undefined, node: Node) {
    if (name && htmlSinks.has(name)) {
      throw new Error(`[postbuild] Unreviewed HTML API ${name} in ${file}:${node.loc?.start.line}`);
    }
  }
  walkJsAst(ast.program, (node) => {
    if (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') {
      const name = staticKey(node.property, node.computed);
      reject(name, node);
      const object = node.object;
      const owner =
        object.type === 'MemberExpression'
          ? staticKey(object.property, object.computed)
          : staticKey(object);
      if (owner === 'document' && (name === 'write' || name === 'writeln')) {
        throw new Error(
          `[postbuild] Unreviewed HTML API document.${name} in ${file}:${node.loc?.start.line}`
        );
      }
    }
    if (node.type === 'ObjectProperty') reject(staticKey(node.key, node.computed), node);
    if (node.type === 'CallExpression' || node.type === 'OptionalCallExpression') {
      // A quoted key can select a sink through a generic property or attribute setter.
      for (const argument of node.arguments) reject(staticKey(argument, true), node);
    }
  });
}

export function verifyDistHtmlSinks(dist: string): number {
  let assets = 0;
  for (const entry of readdirSync(dist, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !/\.[cm]?js$/u.test(entry.name)) continue;
    const file = join(entry.parentPath, entry.name);
    verifyNoExplicitHtmlSinks(readFileSync(file, 'utf8'), file);
    assets++;
  }
  return assets;
}
