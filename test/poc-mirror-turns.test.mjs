// Mirrored turns in the chat list: another surface's turn becomes a user bubble labelled with where it
// came from plus a streaming reply, keyed by its Hermes admission id, and merges with reloaded history
// without duplicates. Pure functions (src/mirror-turns.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
execSync('./node_modules/.bin/esbuild src/mirror-turns.ts --bundle --format=esm --platform=node --outfile=node_modules/.cache/poc-shared-chat/mirror-turns.mjs --log-level=error');
const { applyMirror, mergeHistory, mirrorLabel } = await import('../node_modules/.cache/poc-shared-chat/mirror-turns.mjs');
execSync('./node_modules/.bin/esbuild src/chat-model.ts --bundle --format=esm --platform=node --outfile=node_modules/.cache/poc-shared-chat/chat-model.mjs --log-level=error');
const { applyStream } = await import('../node_modules/.cache/poc-shared-chat/chat-model.mjs');
let n = 0; const fresh = () => `x${n++}`;
const DESKTOP = { name: 'hermes-desktop', kind: 'desktop' };
const turn = (adm, text, extra = {}) => ({ type: 'turn', admissionId: adm, text, client: DESKTOP, inFlight: false, ...extra });
const acts = (adm, ...actions) => ({ type: 'actions', admissionId: adm, actions });
const history = [{ id: 'h1', role: 'user', text: 'earlier' }, { id: 'h2', role: 'assistant', text: 'reply', steps: [], status: 'completed' }];

test('a mirrored turn adds the labelled prompt and a streaming reply keyed by the admission', () => {
  const t = applyMirror(history, turn('adm-1', 'deploy it'), fresh, 1000);
  assert.equal(t.length, 4);
  assert.deepEqual(t[2], { id: 'mu-adm-1', role: 'user', text: 'deploy it', at: 1000, via: 'Desktop', mirrorOf: 'adm-1' });
  assert.equal(t[3].id, 'm-adm-1');
  assert.equal(t[3].runId, 'adm-1');
  assert.equal(t[3].status, 'streaming');
  assert.equal(t[3].mirrored, true);
  assert.equal(t[3].prompt, 'deploy it');
});

test('the same turn twice (a replay, a re-attach) is shown once', () => {
  const once = applyMirror(history, turn('adm-1', 'deploy it'), fresh);
  assert.equal(applyMirror(once, turn('adm-1', 'deploy it', { inFlight: true }), fresh), once);
});

test("the prompt isn't repeated when history already shows it (the turn was in flight at reload)", () => {
  const withPrompt = [...history, { id: 'h3', role: 'user', text: 'deploy it' }];
  const t = applyMirror(withPrompt, turn('adm-1', 'deploy it'), fresh);
  assert.deepEqual(t.map(x => x.id), ['h1', 'h2', 'h3', 'm-adm-1']);
});

test('no prompt bubble for automation or hidden turns', () => {
  const t = applyMirror(history, turn('adm-a', ''), fresh);
  assert.deepEqual(t.map(x => x.id), ['h1', 'h2', 'm-adm-a']);
});

test('stream actions land on the mirrored reply; unknown admissions change nothing', () => {
  let t = applyMirror(history, turn('adm-1', 'go'), fresh);
  t = applyMirror(t, acts('adm-1', { type: 'delta', text: 'Do' }, { type: 'delta', text: 'ne' }), fresh);
  t = applyMirror(t, acts('adm-1', { type: 'approval', approval: { requestId: 'p', generation: 6, title: 'Approval needed', runId: 'adm-1' } }), fresh);
  assert.equal(t.at(-1).text, 'Done');
  assert.equal(t.at(-1).approval.requestId, 'p');
  t = applyMirror(t, acts('adm-1', { type: 'settled', requestId: 'p', generation: 6 }, { type: 'done', status: 'completed' }), fresh);
  assert.equal(t.at(-1).status, 'completed');
  assert.equal(t.at(-1).approval, undefined);
  assert.equal(applyMirror(t, acts('adm-zzz', { type: 'delta', text: 'x' }), fresh), t);
});

test('reloaded history replaces finished mirrored turns and keeps the one still running, without duplicates', () => {
  let shown = applyMirror(history, turn('adm-1', 'first'), fresh);
  shown = applyMirror(shown, acts('adm-1', { type: 'final', text: 'one' }, { type: 'done', status: 'completed' }), fresh);
  shown = applyMirror(shown, turn('adm-2', 'second'), fresh);
  shown = applyMirror(shown, acts('adm-2', { type: 'delta', text: 'tw' }), fresh);
  const reloaded = [...history, { id: 'h3', role: 'user', text: 'first' }, { id: 'h4', role: 'assistant', text: 'one', steps: [], status: 'completed' },
    { id: 'h5', role: 'user', text: 'second' }];
  const merged = mergeHistory(reloaded, shown);
  assert.deepEqual(merged.map(x => x.id), ['h1', 'h2', 'h3', 'h4', 'h5', 'm-adm-2']);
  assert.equal(merged.at(-1).text, 'tw');
  // History without the running turn's prompt yet keeps the mirrored prompt bubble.
  assert.deepEqual(mergeHistory([...history], shown).map(x => x.id).slice(-2), ['mu-adm-2', 'm-adm-2']);
});

test('a mirrored reply left running when the chat closed is ended on the next attach, so history replaces it', () => {
  let shown = applyMirror(history, turn('adm-1', 'first'), fresh);
  shown = applyMirror(shown, acts('adm-1', { type: 'delta', text: 'half' }), fresh);
  shown = applyMirror(shown, turn('adm-2', 'second'), fresh);
  const attached = applyMirror(shown, { type: 'attached', running: ['adm-2'] }, fresh);
  assert.equal(attached.find(x => x.id === 'm-adm-1').status, 'completed', 'not running any more');
  assert.equal(attached.find(x => x.id === 'm-adm-2').status, 'streaming', 'still running: untouched');
  const reloaded = [...history, { id: 'h3', role: 'user', text: 'first' }, { id: 'h4', role: 'assistant', text: 'whole reply', steps: [], status: 'completed' }];
  assert.deepEqual(mergeHistory(reloaded, attached).map(x => x.id), ['h1', 'h2', 'h3', 'h4', 'mu-adm-2', 'm-adm-2']);
  assert.equal(applyMirror(shown, { type: 'attached', running: ['adm-1', 'adm-2'] }, fresh), shown, 'nothing stale: unchanged');
});

test('the label names the surface the way the CLI does', () => {
  assert.equal(mirrorLabel({ kind: 'desktop' }), 'Desktop');
  assert.equal(mirrorLabel({ kind: 'webapp' }), 'Webapp');
  assert.equal(mirrorLabel({ kind: 'tui', name: 'hermes' }), 'TUI');
  assert.equal(mirrorLabel({ name: 'hermes-cli' }), 'hermes-cli');
  assert.equal(mirrorLabel(null), 'another device');
});

test('history rows keep their transcript id, so a reload maps each message to the same turn', async () => {
  execSync('./node_modules/.bin/esbuild src/history-turns.ts --bundle --format=esm --platform=node --outfile=node_modules/.cache/poc-shared-chat/history-turns.mjs --log-level=error');
  const { loadTurns } = await import('../node_modules/.cache/poc-shared-chat/history-turns.mjs');
  const raw = { messages: [{ id: 41, role: 'user', content: 'same', timestamp: 1 }, { id: 42, role: 'assistant', content: 'same', timestamp: 2 }] };
  const a = loadTurns(raw).turns, b = loadTurns(raw).turns;
  assert.deepEqual(a.map(t => t.id), ['h41', 'h42']);
  assert.deepEqual(a.map(t => t.id), b.map(t => t.id));
});

test('history turn ids are scoped to their chat, so the same row id in two profiles never collides', async () => {
  const { loadTurns } = await import('../node_modules/.cache/poc-shared-chat/history-turns.mjs');
  const raw = { messages: [{ id: 41, role: 'user', content: 'hi', timestamp: 1 }] };
  const a = loadTurns(raw, [], 'bot-a').turns[0].id, b = loadTurns(raw, [], 'bot-b').turns[0].id;
  assert.notEqual(a, b);
  assert.equal(a, loadTurns(raw, [], 'bot-a').turns[0].id, 'still stable across reloads');
});

test('reopening a chat mid-turn: the in-flight backfill replaces the shown reply instead of doubling it', () => {
  let t = applyMirror(history, turn('adm-r', 'go'), fresh);
  t = applyMirror(t, acts('adm-r', { type: 'delta', text: 'Hello wor' }), fresh);
  t = applyMirror(t, turn('adm-r', 'go', { inFlight: true }), fresh); // the new mirror begins it again
  t = applyMirror(t, { ...acts('adm-r', { type: 'delta', text: 'Hello wor' }), replace: true }, fresh);
  assert.equal(t.filter(x => x.runId === 'adm-r').map(x => x.text).join(''), 'Hello wor');
});

test('a history reload keeps phone-only notes and failed or cancelled replies it has no row for', () => {
  const local = { id: 'a-local', role: 'assistant', text: 'model: x', steps: [], status: 'completed', local: true };
  const failed = { id: 'm-adm-f', role: 'assistant', text: '', steps: [], status: 'failed', error: 'boom', runId: 'adm-f', mirrored: true };
  const shown = [...history, { id: 'mu-adm-f', role: 'user', text: 'try', mirrorOf: 'adm-f' }, failed, local];
  const reloaded = [...history, { id: 'h3', role: 'user', text: 'try' }];
  const merged = mergeHistory(reloaded, shown);
  assert.deepEqual(merged.map(x => x.id), ['h1', 'h2', 'h3', 'm-adm-f', 'a-local']);
});

test('a failed phone turn Hermes never stored keeps its own message too', () => {
  const mine = { id: 'u9', role: 'user', text: 'look', imageCount: 1 };
  const failed = { id: 'a9', role: 'assistant', text: '', steps: [], status: 'failed', errorCode: 'attachments_unsupported', prompt: 'look' };
  const merged = mergeHistory(history, [...history, mine, failed]);
  assert.deepEqual(merged.map(x => x.id), ['h1', 'h2', 'u9', 'a9']);
});

test("a phone reply's stream never spills into a mirrored reply opened after it", () => {
  const phone = { id: 'a1', role: 'assistant', text: 'mine', steps: [], status: 'streaming', runId: 'adm-p' };
  const mirrored = { id: 'm-adm-x', role: 'assistant', text: '', steps: [], status: 'streaming', runId: 'adm-x', mirrored: true };
  const out = applyStream([phone, mirrored], 'a1', [{ type: 'delta', text: '!' }, { type: 'done', status: 'completed' }], fresh);
  assert.equal(out[0].text, 'mine!');
  assert.equal(out[0].status, 'completed');
  assert.equal(out[1].text, '');
  assert.equal(out[1].status, 'streaming');
});
