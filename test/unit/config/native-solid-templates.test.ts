// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { describe, expect, it } from 'vite-plus/test';

import { verifyNoExplicitHtmlSinks } from '../../../scripts/build/verify-html-sink-output.ts';
import { compileSolidTemplate } from '../../../tooling/vite/plugins/compile-solid-template.ts';
import { replaceSolidTemplates } from '../../../tooling/vite/plugins/native-solid-templates.ts';

const id = '/src/test-fixture.tsx';
const stockImport = 'import { template as _template } from "solid-js/web";';

describe('native Solid template compiler boundary', () => {
  it('rewrites only the template binding and keeps source map input', () => {
    const source = [
      'import { delegateEvents } from "solid-js/web";',
      stockImport,
      'var _a = /*#__PURE__*/_template(`<div>Hello</div>`);',
      'var _b = /*#__PURE__*/_template(`<svg><path/></svg>`, true, true, false);',
      'export const create = () => [_a(), _b.cloneNode()];',
    ].join('\n');
    const result = replaceSolidTemplates(source, id);
    expect(result?.code).toContain('import { createNativeSolidTemplate as _template }');
    expect(result?.code).toContain('import { delegateEvents } from "solid-js/web"');
    expect(result?.code).toContain('/*#__PURE__*/_template(["div",[],["Hello"]])');
    expect(result?.code).toContain('/*#__PURE__*/_template(["svg:path"], true)');
    expect(result?.code).toContain('export const create = () => [_a(), _b.cloneNode()];');
    expect(result?.map.sourcesContent).toEqual([source]);
    expect(replaceSolidTemplates(source, id)?.code).toBe(result?.code);
  });

  it.each([
    ['dynamic input', 'var _a = _template(input);', /literal Solid template/],
    ['interpolation', 'var _a = _template(`<p>${name}</p>`);', /literal Solid template/],
    ['computed flags', 'var _a = _template("<p>", true, enabled, false);', /template flags/],
    ['MathML mode', 'var _a = _template("<math/>", false, false, true);', /template flags/],
    [
      'factory reassignment',
      'var _a = _template("<p>"); _template = other;',
      /Unexpected reference/,
    ],
    [
      'binding escape',
      'var _a = _template("<p>"); const alias = _template;',
      /Unexpected reference/,
    ],
    [
      'nested shadow',
      'var _a = _template("<p>"); function f(_template) {}',
      /Unexpected reference/,
    ],
    ['runtime use', 'const view = () => _template("<p>")();', /Missing expected/],
  ])('fails closed on %s', (_label, source, reason) => {
    expect(() => replaceSolidTemplates(stockImport + '\n' + source, id)).toThrow(reason);
  });

  it.each([
    ['<p>A</p><p>B</p>', false, /single template root/],
    ['<p/>', true, /SVG wrapper/],
    ['<svg><path/><path/></svg>', true, /SVG wrapper/],
    ['<template><x-custom></x-custom></template>', false, /template element/],
    ['<p is="x-custom"></p>', false, /template attribute/],
    ['<iframe title="preview"></iframe>', false, /template element/],
    ['<a href="/unreviewed">link</a>', false, /template attribute/],
    ['<img src="image.png">', false, /template attribute/],
    ['<button onclick="">click</button>', false, /template attribute/],
  ])('rejects template markup outside the reviewed grammar %s', (markup, svg, reason) => {
    expect(() => compileSolidTemplate(markup, svg)).toThrow(reason);
  });
});

describe('emitted HTML sink policy', () => {
  it.each([
    'node.innerHTML = value;',
    'node["outerHTML"] = value;',
    'node?.setHTMLUnsafe(value);',
    'Document.parseHTMLUnsafe(value);',
    'node.insertAdjacentHTML("afterbegin", value);',
    'range.createContextualFragment(value);',
    'const { parseFromString: parse } = parser;',
    'window.document.writeln(value);',
    'node.setAttribute("srcdoc", value);',
    'setProperty(node, "innerHTML", value);',
    'node[`innerHTML`] = value;',
    'setProperty(node, `innerHTML`, value);',
    'Reflect.set(node, `outerHTML`, value);',
    'spread(node, { get "prop:innerHTML"() { return value; } });',
    'spread(node, { "attr:SRCDOC": value });',
    'const { [`insertAdjacentHTML`]: insert } = node;',
    'node.setAttribute(`SRCDOC`, value);',
    'node.setAttributeNS(null, "SrcDoc", value);',
    'const { write: appendMarkup } = window.document;',
    'const appendMarkup = Document.prototype[`writeln`];',
    'node.appendHTMLUnsafe(value);',
    'node.streamReplaceWithHTMLUnsafe();',
  ])('rejects %s', (code) => {
    expect(() => verifyNoExplicitHtmlSinks(code, 'assets/control.js')).toThrow(
      /Unreviewed HTML API/
    );
  });

  it('accepts native DOM writes and Solid prop-name data', () => {
    expect(() =>
      verifyNoExplicitHtmlSinks(
        'const props = new Set(["children", "innerHTML"]); node.textContent = value;',
        'assets/app.js'
      )
    ).not.toThrow();
  });

  it('keeps unrelated write methods and attribute values outside the explicit check', () => {
    expect(() =>
      verifyNoExplicitHtmlSinks(
        'const { write } = stream; stream.write(value); node.setAttribute("title", "SRCDOC");' +
          'spread(node, { "prop:value": value, "attr:title": value });',
        'assets/app.js'
      )
    ).not.toThrow();
  });

  it('reports setHTML separately because it intrinsically sanitizes input', () => {
    expect(() => verifyNoExplicitHtmlSinks('node.setHTML(value);', 'assets/control.js')).toThrow(
      /Unreviewed sanitizing HTML API setHTML/
    );
  });
});
