// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { untrack } from 'solid-js';

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

type Attribute = readonly [name: string, value: string, namespace?: string];
export type StaticElement = readonly [
  name: string,
  attributes?: ReadonlyArray<Attribute>,
  children?: ReadonlyArray<StaticNode>,
];
export type StaticNode = string | readonly [null, string] | StaticElement;

let templateDocument: Document | undefined;

function createNode(owner: Document, shape: StaticNode): Node {
  if (typeof shape === 'string') return owner.createTextNode(shape);
  const [name, attributes, children] = shape;
  if (name === null) return owner.createComment(attributes);

  const element = name.startsWith('svg:')
    ? owner.createElementNS(SVG_NAMESPACE, name.slice(4))
    : owner.createElement(name);
  for (const [key, value, namespace] of attributes ?? []) {
    if (namespace) element.setAttributeNS(namespace, key, value);
    else element.setAttribute(key, value);
  }
  const parent = element instanceof HTMLTemplateElement ? element.content : element;
  for (const child of children ?? []) parent.appendChild(createNode(parent.ownerDocument, child));
  return element;
}

export function createNativeSolidTemplate(shape: StaticElement, importNode = false) {
  let prototype: Node | undefined;
  const create = () =>
    (prototype ??= createNode(
      (templateDocument ??= document.createElement('template').content.ownerDocument),
      shape
    ));
  const clone = () =>
    importNode ? untrack(() => document.importNode(create(), true)) : create().cloneNode(true);
  clone.cloneNode = clone;
  return clone;
}
