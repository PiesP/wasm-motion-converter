// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { createNativeSolidTemplate } from '@components/solid-native-template';
import { describe, expect, it } from 'vite-plus/test';

import { compileSolidTemplate } from '../../../tooling/vite/plugins/compile-solid-template.ts';

function snapshot(node: Node): unknown {
  if (!(node instanceof Element)) return [node.nodeType, node.nodeValue];
  const children = node instanceof HTMLTemplateElement ? node.content.childNodes : node.childNodes;
  return [
    node.nodeType,
    node.localName,
    node.namespaceURI,
    [...node.attributes].map(({ localName, namespaceURI, prefix, value }) => [
      localName,
      namespaceURI,
      prefix,
      value,
    ]),
    [...children].map(snapshot),
  ];
}

describe('Solid native templates in the browser', () => {
  it.each([
    ['<div>Text &amp; café<!--anchor--><strong>nested</strong></div>', false],
    ['<table><tr><td>A<td>B<tr><td>C</table>', false],
    ['<select><option>A<option selected>B</select>', false],
    ['<template><table><tr><td>A</table><template><b>B</b></template></template>', false],
    [
      '<svg viewBox="0 0 1 1"><foreignObject xml:lang="fr"><div><!--a-->HTML</div></foreignObject><g xlink:title="SVG"></g></svg>',
      false,
    ],
    ['<svg><g><circle cx="1"/></g></svg>', true],
  ])('preserves the parsed DOM through cloning and importing %s', (markup, unwrapSvg) => {
    const parsed = document.createElement('template');
    parsed.innerHTML = markup;
    const expected = unwrapSvg
      ? parsed.content.firstElementChild!.firstElementChild!
      : parsed.content.firstElementChild!;
    const shape = compileSolidTemplate(markup, unwrapSvg);
    const clone = createNativeSolidTemplate(shape);
    const imported = createNativeSolidTemplate(shape, true);
    const first = clone();
    const repeat = clone.cloneNode();
    const inDocument = imported();
    expect(snapshot(first)).toEqual(snapshot(expected));
    expect(snapshot(repeat)).toEqual(snapshot(expected));
    expect(snapshot(inDocument)).toEqual(snapshot(expected));
    expect(first.ownerDocument).toBe(expected.ownerDocument);
    expect(inDocument.ownerDocument).toBe(document);
    expect(first).not.toBe(repeat);
    expect(first).not.toBe(inDocument);
    if (first instanceof HTMLSelectElement && expected instanceof HTMLSelectElement) {
      expect(first.selectedIndex).toBe(expected.selectedIndex);
      expect(first.value).toBe(expected.value);
    }

    if (first instanceof Element) first.setAttribute('data-mutated', '');
    expect(snapshot(clone())).toEqual(snapshot(expected));
  });
});
