// Greptile findings on the merged DS v0.2 redesign (PR #4 re-review):
// 1. setTheme must hand out new text style objects, because React Native skips a style object it
//    has already seen (same reference), so a colour mutated in place never reaches the screen.
// 2. The first-run cover must keep its entry buttons reachable with large text on a short screen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

execSync('./node_modules/.bin/esbuild src/ui/theme.ts --bundle --platform=node --format=esm --alias:react-native=./test/rn-shim.mjs --outfile=node_modules/.cache/hm-test/theme.js --log-level=error');
const t = await import('../node_modules/.cache/hm-test/theme.js?ds-theme-cover');

test('a theme change replaces every text style object instead of mutating it in place', () => {
  t.setTheme('light');
  const before = { ...t.type };
  const beforeColors = Object.fromEntries(Object.entries(before).map(([k, v]) => [k, v.color]));
  t.setTheme('dark');
  for (const [name, style] of Object.entries(t.type)) {
    assert.notEqual(style, before[name], `type.${name} must be a new object so React Native re-applies it`);
    assert.equal(before[name].color, beforeColors[name], `the old type.${name} object is left untouched`);
  }
  assert.equal(t.type.body.color, t.colors.text);
  assert.equal(t.type.label.color, t.colors.muted);
  assert.equal(t.type.bodySm.color, t.colors.textSecondary);
  assert.equal(t.type.caption.color, t.colors.dim);
  assert.equal(t.type.eyebrow.color, t.colors.muted);
  assert.equal(t.type.hero.color, t.colors.coral);
  assert.equal(t.type.civic.color, t.colors.coral);
  assert.equal(t.type.metric.color, t.colors.coral);
  assert.notEqual(t.type.body.color, beforeColors.body, 'dark text differs from light text');
  // Everything except the colour is kept.
  assert.equal(t.type.hero.fontSize, before.hero.fontSize);
  // Re-applying the same theme on every render must not churn objects (no needless native updates).
  const dark = t.type.label;
  t.setTheme('dark');
  assert.equal(t.type.label, dark, 'an unchanged theme keeps the same objects');
  t.setTheme('light');
  assert.equal(t.type.label.color, t.colors.muted);
});

test('the first-run cover scrolls instead of pushing its buttons off a short screen', () => {
  const cover = readFileSync('src/ui/cover.tsx', 'utf8');
  const body = cover.slice(cover.indexOf('export function Cover'));
  assert.match(body, /return \(\s*<ScrollView\b/, 'the cover root scrolls');
  assert.match(body, /contentContainerStyle=\{\{[^}]*flexGrow: 1/, 'content still fills a normal screen');
  // The wordmark and index number are artwork sized from the window, not reading text: they must not
  // grow again with the system font scale.
  for (const word of ['HER', 'MIONE', '01']) {
    const m = body.match(new RegExp(`<Text([^>]*)>${word}</Text>`));
    assert.ok(m, `${word} is drawn`);
    assert.match(m[1], /allowFontScaling=\{false\}/, `${word} ignores the font scale`);
  }
});
