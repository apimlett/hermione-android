// Fixes for the three findings from the DS v0.2 review (Greptile on PR #1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

execSync('./node_modules/.bin/esbuild test/attention-geometry-entry.ts --bundle --platform=node --format=esm --outfile=node_modules/.cache/hm-test/attention-geometry.js --log-level=error');
const g = await import('../node_modules/.cache/hm-test/attention-geometry.js?ds-fixes');
const src = (f) => readFileSync(f, 'utf8');

test('attention cards stay full size until the carousel itself reaches the top of Home', () => {
  const top = 420; // carousel below masthead, search, main agent and metrics
  for (const listOffset of [0, 56, 104, 300, top])
    assert.equal(g.ringSelectionFromScrollOffset(g.carouselScrollOffset(listOffset, top), 3, 0).compact, false, `offset ${listOffset}`);
  assert.equal(g.ringSelectionFromScrollOffset(g.carouselScrollOffset(top + g.MORPH_END_OFFSET, top), 3, 0).compact, true);
  assert.equal(g.carouselScrollOffset(10, 420), 0);
  const home = src('app/index.tsx');
  assert.match(home, /scrollY=\{carouselScroll\}/, 'carousel gets the carousel-relative offset');
  assert.match(home, /onLayout=\{\(e\) => carouselTop\.set\(e\.nativeEvent\.layout\.y\)\}/);
});

function files(dir) {
  return readdirSync(dir).flatMap((n) => { const p = join(dir, n); return statSync(p).isDirectory() ? files(p) : p.endsWith('.tsx') ? [p] : []; });
}

test('a theme change re-renders screens without remounting the stack', () => {
  const layout = src('app/_layout.tsx');
  assert.doesNotMatch(layout, /<Stack[^>]*\bkey=/, 'no Stack key: remounting discards unsaved form fields');
  assert.match(layout, /<ThemeModeContext\.Provider value=\{mode\}>/);
  const missing = [];
  for (const f of files('app')) {
    if (f.endsWith('_layout.tsx')) continue;
    const s = src(f);
    if (/export default function/.test(s) && !/useThemeMode\(\)/.test(s)) missing.push(`${f} (screen)`);
  }
  for (const f of [...files('app'), ...files('src')]) {
    const s = src(f);
    for (const m of s.matchAll(/memo\(function (\w+)\s*\(/g)) {
      // The hook call sits at the top of the component body, well within its first lines.
      if (!s.slice(m.index, m.index + 1500).includes('useThemeMode()')) missing.push(`${f} ${m[1]} (memo)`);
    }
  }
  assert.deepEqual(missing, [], 'every screen and memoized component must re-render on theme change');
  assert.match(src('app/index.tsx'), /extraData=\{themeMode\}/);
  assert.match(src('app/bot/screen.tsx'), /extraData=\{themeMode\}/);
});

const luminance = (hex) => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

test('small white labels sit on a fill with at least 4.5:1 contrast in both themes', () => {
  const theme = src('src/ui/theme.ts');
  const solids = [...theme.matchAll(/coralSolid: "(#[0-9A-Fa-f]{6})"/g)].map((m) => m[1]);
  const onCoral = [...theme.matchAll(/onCoral: "(#[0-9A-Fa-f]{6})"/g)].map((m) => m[1]);
  assert.equal(solids.length, 2, 'light and dark both define coralSolid');
  solids.forEach((s, i) => assert.ok(contrast(s, onCoral[i]) >= 4.5, `${s} on ${onCoral[i]} is ${contrast(s, onCoral[i]).toFixed(2)}:1`));
  const kit = src('src/ui/kit.tsx');
  assert.match(kit, /backgroundColor: selected \? colors\.coralSolid/, 'selected Chip');
  assert.match(kit, /backgroundColor: on \? colors\.coralSolid/, 'active BottomNav tab');
  assert.match(src('app/index.tsx'), /unread`\} style=\{\{[^}]*backgroundColor: colors\.coralSolid/, 'unread count');
});
