// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';

import type { StaticElement, StaticNode } from '../../../src/components/solid-native-template.ts';

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const unsafeElements = new Set([
  'applet',
  'base',
  'embed',
  'frame',
  'frameset',
  'iframe',
  'link',
  'meta',
  'noembed',
  'noframes',
  'noscript',
  'object',
  'plaintext',
  'script',
  'style',
  'xmp',
  'animate',
  'animateMotion',
  'animateTransform',
  'set',
]);
const urlAttributes = new Set([
  'action',
  'background',
  'cite',
  'data',
  'formaction',
  'href',
  'ping',
  'poster',
  'src',
  'srcset',
]);
const approvedHrefs = new Set([
  '#main-content',
  '/notices/',
  'https://github.com/PiesP/wasm-motion-converter/issues',
]);

type HtmlNode = DefaultTreeAdapterTypes.ChildNode;
type HtmlElement = DefaultTreeAdapterTypes.Element;

function isElement(node: HtmlNode | undefined): node is HtmlElement {
  return !!node && 'tagName' in node;
}

function formatElement(node: HtmlElement): StaticElement {
  const { tagName, namespaceURI } = node;
  if (
    (namespaceURI !== HTML_NAMESPACE && namespaceURI !== SVG_NAMESPACE) ||
    tagName.includes('-') ||
    unsafeElements.has(tagName)
  ) {
    throw new Error(`Unsupported template element <${tagName}>`);
  }
  const attributes = node.attrs.map((attribute) => {
    const { name, value, namespace, prefix } = attribute;
    if (
      /^on/i.test(name) ||
      name === 'is' ||
      name === 'srcdoc' ||
      (urlAttributes.has(name) &&
        (name !== 'href' || namespace || tagName !== 'a' || !approvedHrefs.has(value)))
    ) {
      throw new Error(`Unsupported template attribute ${name}`);
    }
    return namespace
      ? ([prefix ? `${prefix}:${name}` : name, value, namespace] as const)
      : ([name, value] as const);
  });
  // parse5 models a nested HTML template's content as a separate fragment.
  const descendants =
    'content' in node
      ? (node as DefaultTreeAdapterTypes.Template).content.childNodes
      : node.childNodes;
  const childNodes = descendants.map(formatNode);
  const name = namespaceURI === SVG_NAMESPACE ? `svg:${tagName}` : tagName;
  if (childNodes.length) return [name, attributes, childNodes];
  return attributes.length ? [name, attributes] : [name];
}

function formatNode(node: HtmlNode): StaticNode {
  if (isElement(node)) return formatElement(node);
  if ('value' in node) return node.value;
  if ('data' in node) return [null, node.data];
  throw new Error(`Unsupported template node ${node.nodeName}`);
}

export function compileSolidTemplate(markup: string, unwrapSvg: boolean): StaticElement {
  // parse5's default fragment context is an HTML template, as in Solid's DOM runtime.
  const { childNodes } = parseFragment(markup);
  const root = childNodes[0];
  if (childNodes.length !== 1 || !isElement(root)) {
    throw new Error('Expected a single template root element');
  }
  if (!unwrapSvg) return formatElement(root);
  const [child] = root.childNodes;
  if (
    root.namespaceURI !== SVG_NAMESPACE ||
    root.tagName !== 'svg' ||
    root.attrs.length ||
    root.childNodes.length !== 1 ||
    !isElement(child) ||
    child.namespaceURI !== SVG_NAMESPACE
  ) {
    throw new Error('Expected the Solid SVG wrapper with one SVG element');
  }
  return formatElement(child);
}
