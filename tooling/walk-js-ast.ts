// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { VISITOR_KEYS, type Node } from '@babel/types';

export function walkJsAst(node: Node, visit: (node: Node, parent?: Node) => void, parent?: Node) {
  visit(node, parent);
  for (const key of VISITOR_KEYS[node.type] ?? []) {
    const value = node[key as keyof Node] as Node | Array<Node | null> | null | undefined;
    for (const child of Array.isArray(value) ? value : [value]) {
      if (child) walkJsAst(child, visit, node);
    }
  }
}
