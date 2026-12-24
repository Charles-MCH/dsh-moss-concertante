/**
 * Unit tests for the client bundler's require scanner (`client/bundle.mjs`).
 *
 * P3-6: REQUIRE_CALL must match double-quoted, single-quoted AND template
 * literal require calls, so a non-baseline module cannot slip past the
 * allowlist just by being emitted with single quotes (or backticks).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EXTERNALS, REQUIRE_CALL, rewriteRequires } from '../bundle.mjs';

const FROM = '/tmp/mlg-bundle-fixture/entry.js';

test('REQUIRE_CALL matches double-quoted, single-quoted and template require calls', () => {
  const samples = [
    ['const a = require("react");', 'react'],
    ["const a = require('react');", 'react'],
    ['const a = require(`react`);', 'react'],
    ['const a = require( "react-dom" );', 'react-dom'],
    ["require( 'node:fs' )", 'node:fs'],
    ['require(`node:fs`)', 'node:fs'],
  ];
  for (const [code, expected] of samples) {
    REQUIRE_CALL.lastIndex = 0;
    const match = REQUIRE_CALL.exec(code);
    assert.ok(match, `expected a match in ${code}`);
    const specifier = match[1] ?? match[2] ?? match[3];
    assert.equal(specifier, expected, code);
  }
  // Interpolated templates are not silent exemptions either: the scanner must
  // still see the specifier text (which then fails the non-baseline check).
  REQUIRE_CALL.lastIndex = 0;
  const interpolated = REQUIRE_CALL.exec('require(`node:${name}`)');
  assert.ok(interpolated, 'template literal require is matched');
});

test('single-quoted non-baseline require is rejected by rewriteRequires', () => {
  for (const code of [
    "const fs = require('fs');",
    'const cp = require("child_process");',
    'const os = require(`node:os`);',
    "const remote = require('@deepseek-ai/dsh-tools');",
  ]) {
    assert.throws(
      () => rewriteRequires(code, FROM, new Set()),
      /requires non-baseline module/u,
      code,
    );
  }
});

test('baseline externals (react / react-dom) pass untouched in every quote style', () => {
  assert.equal(EXTERNALS.has('react'), true);
  assert.equal(EXTERNALS.has('react-dom'), true);
  const code = "const React = require('react');\nconst dom = require(\"react-dom\");\nconst both = require(`react-dom`);";
  assert.equal(rewriteRequires(code, FROM, new Set()), code);
});

test('relative requires are rewritten to normalized bundle ids and tracked', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mlg-bundle-'));
  try {
    writeFileSync(join(dir, 'helper.js'), 'module.exports = 1;');
    writeFileSync(join(dir, 'entry.js'), "const a = require('./helper');");
    const seen = new Set();
    const rewritten = rewriteRequires("const a = require('./helper');", join(dir, 'entry.js'), seen);
    assert.match(rewritten, /^const a = require\(".*helper\.js"\);$/u);
    assert.equal(seen.size, 1);
    assert.ok([...seen][0].endsWith('helper.js'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
