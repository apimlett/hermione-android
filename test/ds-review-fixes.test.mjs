// Fixes for the three findings from the DS v0.2 review (Greptile on PR #1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

execSync('./node_modules/.bin/esbuild test/attention-geometry-entry.ts --bundle --platform=node --format=esm --outfile=node_modules/.cache/hm-test/attention-geometry.js --log-level=error');
const g = await import('../node_modules/.cache/hm-test/attention-geometry.js?ds-fixes');
const src = (f) => readFileSync(f, 'utf8');

test('attention cards scroll with Home and never stop responding to taps', () => {
  // The scroll-driven collapse into a ring row is gone: the carousel sits well down Home with no
  // sticky header, so cards went untappable before they were reached and the rings were off-screen.
  const carousel = src('src/ui/attention-carousel.tsx');
  assert.doesNotMatch(carousel, /scrollY/, 'carousel does not depend on Home scrolling');
  assert.doesNotMatch(carousel, /RingRow|compact/);
  assert.doesNotMatch(carousel, /pointerEvents=\{[^}]*\?\s*"none"/, 'cards are never conditionally untappable');
  assert.doesNotMatch(src('app/index.tsx'), /<AttentionCarousel[^>]*scrollY/);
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
  // Module-level values that read the palette are fixed at import time and never follow the theme.
  const frozen = [];
  for (const f of [...files('app'), ...files('src')])
    src(f).split('\n').forEach((line, i) => { if (/^(export )?const \w+\s*(:[^=]+)?=(?!.*=>).*\bcolors\./.test(line)) frozen.push(`${f}:${i + 1}`); });
  assert.deepEqual(frozen, [], 'read colors inside a component or function, not at module scope');
  // Worklets must not capture the mutable colors object (stale copy; frozen in dev builds).
  const composer = src('src/ui/composer.tsx');
  const disc = composer.slice(composer.indexOf('const disc = useAnimatedStyle'), composer.indexOf('const icon = useAnimatedStyle'));
  assert.doesNotMatch(disc, /colors\./, 'send disc worklet takes palette strings, not colors');
  assert.match(disc, /\[idle, action\]\);/, 'and re-creates when they change');
  for (const f of ['app/index.tsx', 'app/bot/screen.tsx']) assert.match(src(f), /extraData=\{\s*themeMode\s*\}/, `${f} list re-renders its rows`);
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
  const warnings = [...theme.matchAll(/warning: "(#[0-9A-Fa-f]{6})"/g)].map((m) => m[1]);
  const onWarnings = [...theme.matchAll(/onWarning: "(#[0-9A-Fa-f]{6})"/g)].map((m) => m[1]);
  assert.equal(onWarnings.length, 2);
  warnings.forEach((w, i) => assert.ok(contrast(w, onWarnings[i]) >= 4.5, `search highlight ${onWarnings[i]} on ${w}`));
  assert.match(src('src/ui/markdown.tsx'), /backgroundColor: colors\.warning, color: colors\.onWarning/);
  const kit = src('src/ui/kit.tsx');
  assert.match(kit, /selected \? colors\.coralSolid/, 'selected Chip');
  assert.match(kit, /on \? colors\.coralSolid/, 'active BottomNav tab');
  assert.match(src('app/index.tsx'), /unread`\}[^>]*colors\.coralSolid/, 'unread count');
});
