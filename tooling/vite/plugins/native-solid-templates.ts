// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { parse } from '@babel/parser';
import type { ImportDeclaration, Node } from '@babel/types';
import MagicString from 'magic-string';
import type { Plugin } from 'vite-plus';

import { walkJsAst } from '../../walk-js-ast.ts';
import { compileSolidTemplate } from './compile-solid-template.ts';

const solidWeb = 'solid-js/web';
const builder = '/src/components/solid-native-template.ts';

function staticTemplate(source: string, node: Node | undefined): string {
  if (node?.type === 'StringLiteral') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) {
    const markup = node.quasis[0]?.value.cooked;
    if (typeof markup === 'string') return markup;
  }
  throw new Error(`Expected a literal Solid template near offset ${node?.start ?? source.length}`);
}

export function replaceSolidTemplates(code: string, id: string) {
  if (!code.includes(solidWeb)) return null;
  const { program } = parse(code, { sourceType: 'module', plugins: ['typescript'] });
  const bindings = new Set<string>();
  const imports = new Map<ImportDeclaration, string>();
  const templateCalls = new Set<Node>();
  const edits = new MagicString(code);

  for (const statement of program.body) {
    if (statement.type !== 'ImportDeclaration' || statement.source.value !== solidWeb) continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type !== 'ImportSpecifier') continue;
      const name =
        specifier.imported.type === 'Identifier'
          ? specifier.imported.name
          : specifier.imported.value;
      if (name !== 'template') continue;
      if (statement.specifiers.length !== 1) {
        throw new Error('Expected a standalone Solid template import');
      }
      bindings.add(specifier.local.name);
      imports.set(statement, specifier.local.name);
    }
  }

  if (!bindings.size) return null;
  for (const statement of program.body) {
    if (statement.type !== 'VariableDeclaration' || statement.kind !== 'var') continue;
    for (const { init } of statement.declarations) {
      if (
        init?.type !== 'CallExpression' ||
        init.callee.type !== 'Identifier' ||
        !bindings.has(init.callee.name)
      )
        continue;
      const [markup, ...flags] = init.arguments;
      if (
        (flags.length !== 0 && flags.length !== 3) ||
        flags.some((flag) => flag.type !== 'BooleanLiteral') ||
        (flags[2]?.type === 'BooleanLiteral' && flags[2].value)
      ) {
        throw new Error('Unsupported Solid template flags');
      }
      const importNode = flags[0]?.type === 'BooleanLiteral' && flags[0].value;
      const unwrapSvg = flags[1]?.type === 'BooleanLiteral' && flags[1].value;
      const shape = compileSolidTemplate(staticTemplate(code, markup), unwrapSvg);
      const end = init.arguments.at(-1)?.end;
      if (markup?.start == null || end == null)
        throw new Error('Solid template argument range missing');
      edits.overwrite(markup.start, end, `${JSON.stringify(shape)}${importNode ? ', true' : ''}`);
      templateCalls.add(init.callee);
    }
  }
  if (!templateCalls.size) throw new Error('Missing expected Solid template declaration');

  // Reject escaping bindings and same-name shadows instead of guessing at their scope.
  walkJsAst(program, (node, parent) => {
    if (
      node.type === 'Identifier' &&
      bindings.has(node.name) &&
      parent?.type !== 'ImportSpecifier' &&
      !templateCalls.has(node)
    ) {
      throw new Error(`Unexpected reference to Solid template binding ${node.name}`);
    }
  });

  for (const [statement, name] of imports) {
    if (statement.start == null || statement.end == null) {
      throw new Error('Solid template import range missing');
    }
    edits.overwrite(
      statement.start,
      statement.end,
      `import { createNativeSolidTemplate as ${name} } from "${builder}";`
    );
  }

  return {
    code: edits.toString(),
    map: edits.generateMap({ source: id, includeContent: true, hires: true }),
  };
}

export function nativeSolidTemplatesPlugin(): Plugin {
  return {
    name: 'dropconvert-native-solid-templates',
    // Runs immediately after the pre-enforced Solid plugin and before chunk hashing.
    enforce: 'pre',
    transform(code, id) {
      if (!/\.[jt]sx$/.test(id.split('?')[0] ?? '') || id.includes('/node_modules/')) return null;
      return replaceSolidTemplates(code, id);
    },
  };
}
