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
  'setHTMLUnsafe',
  'appendHTMLUnsafe',
  'prependHTMLUnsafe',
  'beforeHTMLUnsafe',
  'afterHTMLUnsafe',
  'replaceWithHTMLUnsafe',
  'streamHTMLUnsafe',
  'streamAppendHTMLUnsafe',
  'streamPrependHTMLUnsafe',
  'streamBeforeHTMLUnsafe',
  'streamAfterHTMLUnsafe',
  'streamReplaceWithHTMLUnsafe',
  'parseHTMLUnsafe',
  'parseFromString',
  'createContextualFragment',
]);
const htmlProperties = new Set(['innerHTML', 'outerHTML', 'srcdoc']);

function staticKey(node: Node | null | undefined, computed = false): string | undefined {
  if (node?.type === 'StringLiteral') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? undefined;
  }
  if (node?.type === 'Identifier' && !computed) return node.name;
  return undefined;
}

function isMember(node: Node | null | undefined) {
  return node?.type === 'MemberExpression' || node?.type === 'OptionalMemberExpression';
}

function isDocumentReference(node: Node | null | undefined): boolean {
  if (!isMember(node)) return node?.type === 'Identifier' && node.name === 'document';
  const key = staticKey(node.property, node.computed);
  return key === 'document' || (key === 'prototype' && staticKey(node.object) === 'Document');
}

export function verifyNoExplicitHtmlSinks(code: string, file: string): void {
  const ast = parse(code, { sourceType: 'module', sourceFilename: file });
  function reject(name: string | undefined, node: Node) {
    if (name === 'setHTML') {
      throw new Error(
        `[postbuild] Unreviewed sanitizing HTML API ${name} in ${file}:${node.loc?.start.line}`
      );
    }
    if (name && htmlSinks.has(name)) fail(name, node);
  }
  function fail(name: string, node: Node): never {
    throw new Error(`[postbuild] Unreviewed HTML API ${name} in ${file}:${node.loc?.start.line}`);
  }
  function checkDocumentWrite(name: string | undefined, node: Node) {
    if (name === 'write' || name === 'writeln') fail(`document.${name}`, node);
  }
  walkJsAst(ast.program, (node) => {
    if (isMember(node)) {
      const name = staticKey(node.property, node.computed);
      reject(name, node);
      if (isDocumentReference(node.object)) checkDocumentWrite(name, node);
    }
    if (
      node.type === 'VariableDeclarator' &&
      node.id.type === 'ObjectPattern' &&
      isDocumentReference(node.init)
    ) {
      for (const property of node.id.properties) {
        if (property.type === 'ObjectProperty') {
          checkDocumentWrite(staticKey(property.key, property.computed), property);
        }
      }
    }
    if (node.type === 'ObjectProperty' || node.type === 'ObjectMethod') {
      const name = staticKey(node.key, node.computed);
      reject(name, node);
      // Solid's generic JSX spread forwards these directive keys to native writes.
      if (
        (name?.startsWith('prop:') && htmlProperties.has(name.slice(5))) ||
        name?.toLowerCase() === 'attr:srcdoc'
      ) {
        fail(name, node);
      }
    }
    if (node.type === 'CallExpression' || node.type === 'OptionalCallExpression') {
      if (isMember(node.callee)) {
        const method = staticKey(node.callee.property, node.callee.computed);
        const attributeKey =
          method === 'setAttribute'
            ? node.arguments[0]
            : method === 'setAttributeNS'
              ? node.arguments[1]
              : undefined;
        if (staticKey(attributeKey, true)?.toLowerCase() === 'srcdoc') fail('srcdoc', node);
      }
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
