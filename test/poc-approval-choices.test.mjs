// Approval prompts carry the exact choices Hermes accepts for that prompt. Protected instruction-file
// writes and file edits only accept once/deny; sending session/always there is refused with
// 400 invalid_params (gateway/session_pending_controls.py). The phone must offer only what the
// server listed, refuse anything else locally, and drop a prompt answered on another surface.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const ts = createRequire(import.meta.url)('typescript');
// Same transpile/load harness as poc-controls-state.test.mjs (copied so importing it doesn't re-run its tests).
function load(path, mocks = {}) {
  const source = readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', code)(id => {
    if (Object.hasOwn(mocks, id)) return mocks[id];
    throw new Error(`Unexpected dependency: ${id}`);
  }, module, module.exports);
  return module.exports;
}
function app(client, background = false, notify = null) {
  const notifications = [];
  let stateIndex = 0, aborted = 0, callback;
  let chats = {};
  const backend = { chat: () => client, botChatSession: async () => 's1' };
  const noop = () => {};
  const handle = () => aborted++;
  client.streamTurn = (sid, input, cb) => { callback = cb; return handle; };
  const hooks = { live: { get: () => ({ chats }) }, EMPTY: { turns: [], busy: false },
    setChats: f => { chats = f(chats); }, setPreview: noop, setUnread: noop, setHappy: noop,
    touch: noop, nextId: (() => { let i = 0; return () => `t${++i}`; })(), raf: f => f(),
    retryReason: () => null, plain: s => s, AppCtx: { Provider: 'Provider' } };
  const jsx = (type, props) => ({ type, props });
  const module = load('src/app-state.tsx', {
    react: { useState: initial => [stateIndex++ === 1 ? {} : initial, noop], useRef: v => ({ current: v === true && background ? false : v }), useCallback: f => f, useMemo: f => f(), useEffect: noop },
    'react/jsx-runtime': { jsx, jsxs: jsx }, 'react-native': { AppState: {} },
    './backend': {}, './chat-tools': { buildInput: x => x }, './notify': notify ?? { notifyApproval: (...args) => notifications.push(args) }, './chat-model': model,
    './run-stream': { newRunKey: () => 'key' }, './ui/haptics': {}, './config': {},
    './demo-backend': { DemoBackend: class {} }, './live-backend': { LiveBackend: class { constructor() { return backend; } } },
    './secure': {}, './notices': {}, './history-turns': {}, './chat-sync': { mergeHistory: (h) => h, reduceChat: (c) => ({ chat: c, effects: [] }) }, './files': {}, './slash': {}, './app-state-hooks': hooks,
  });
  const ctx = module.AppProvider({ children: null }).props.value;
  return { ctx, emit: a => callback(a), chats: () => chats, aborted: () => aborted, notifications };
}

const model = load('src/chat-model.ts');
const ev = (event, data) => model.toAction(event, JSON.stringify(data));
const approvalOf = (actions) => actions.find((a) => a.type === 'approval')?.approval;

test('approval.request keeps the server-offered choices', () => {
  const a = approvalOf(ev('approval.request', { run_id: 'r1', prompt_id: 'p1', execution_generation: 2, kind: 'approval',
    command: '<write to AGENTS.md>', description: 'Protected agent-instruction file', choices: ['once', 'deny'] }));
  assert.deepEqual(a.choices, ['once', 'deny']);
  assert.equal(a.requestId, 'p1');
  assert.equal(a.generation, 2);
});

test('unknown choice values are dropped; missing choices fall back to once/deny', () => {
  assert.deepEqual(approvalOf(ev('approval.request', { run_id: 'r', request_id: 'p', choices: ['once', 'bogus', 'always', 'deny'] })).choices,
    ['once', 'always', 'deny']);
  assert.deepEqual(approvalOf(ev('approval.request', { run_id: 'r', request_id: 'p' })).choices, ['once', 'deny']);
});

test('the card title is not the bare word "approval"', () => {
  const a = approvalOf(ev('approval.request', { run_id: 'r', prompt_id: 'p', kind: 'approval', description: 'Protected agent-instruction file', command: '<write to AGENTS.md>', choices: ['once', 'deny'] }));
  assert.notEqual(a.title.toLowerCase(), 'approval');
  assert.equal(a.detail, '<write to AGENTS.md>');
});

test('approval.settled / clarify.settled clear only the matching prompt', () => {
  const settled = ev('approval.settled', { run_id: 'r1', prompt_id: 'p1', execution_generation: 2 });
  assert.ok(settled.some((a) => a.type === 'settled' && a.requestId === 'p1' && a.generation === 2));
  const req = approvalOf(ev('approval.request', { run_id: 'r1', prompt_id: 'p1', execution_generation: 2, choices: ['once', 'deny'] }));
  const t = model.reduce({ ...model.initialTurn('a'), runId: 'r1' }, { type: 'approval', approval: req });
  assert.ok(t.approval);
  const other = model.reduce(t, { type: 'settled', requestId: 'p0', generation: 2 });
  assert.ok(other.approval, 'a different prompt settling must not clear this one');
  const staleGen = model.reduce(t, { type: 'settled', requestId: 'p1', generation: 1 });
  assert.ok(staleGen.approval, 'an older generation settling must not clear this one');
  assert.equal(model.reduce(t, { type: 'settled', requestId: 'p1', generation: 2 }).approval, undefined);
  assert.ok(ev('clarify.settled', { run_id: 'r1', prompt_id: 'q1', execution_generation: 0 }).some((a) => a.type === 'settled' && a.requestId === 'q1'));
});

test('approve() refuses a choice the prompt does not offer, without calling Hermes', async () => {
  const calls = [];
  const client = { approve: async (...args) => { calls.push(args); } };
  const s = app(client);
  const bot = { id: 'b' };
  await s.ctx.send(bot, 'hi');
  const turnId = s.chats().b.turns.at(-1).id;
  s.emit({ type: 'run', runId: 'r1' });
  s.emit({ type: 'approval', approval: { runId: 'r1', requestId: 'p1', generation: 3, title: 'Approval needed', choices: ['once', 'deny'] } });
  await assert.rejects(s.ctx.approve(bot, turnId, 'always'), /only|offer/i);
  await assert.rejects(s.ctx.approve(bot, turnId, 'session'), /only|offer/i);
  assert.equal(calls.length, 0);
  assert.ok(s.chats().b.turns.at(-1).approval, 'refused locally: the prompt is still waiting');
  await s.ctx.approve(bot, turnId, 'once');
  assert.deepEqual(calls, [['r1', 'p1', 3, 'once']]);
});

test('client.approve() refuses an empty request id instead of sending a body Hermes will reject', async () => {
  const hermes = load('src/hermes.ts', { 'expo/fetch': { fetch: () => assert.fail('no network') }, './sse': { SseParser: class {} }, './chat-model': model, './run-stream': {}, './errors': { HermesError: class extends Error {}, toHermesError: () => new Error('x') } });
  const sent = [];
  const c = Object.create(hermes.HermesClient.prototype);
  c.json = async (...args) => { sent.push(args); };
  assert.throws(() => c.approve('r1', '', 0, 'once'), /request/i);
  assert.equal(sent.length, 0);
});

function renderCard(approval) {
  const jsx = (type, props) => ({ type, props });
  let index = 0; const values = [];
  const { ApprovalCard } = load('src/ui/approval-card.tsx', {
    react: { useState: initial => { const i = index++; if (!(i in values)) values[i] = initial; return [values[i], v => { values[i] = v; }]; } },
    'react/jsx-runtime': { jsx, jsxs: jsx }, 'lucide-react-native': { ShieldQuestion: 'Icon' },
    'react-native': Object.fromEntries(['ActivityIndicator', 'Pressable', 'Text', 'TextInput', 'View'].map(x => [x, x])),
    './haptics': { tapHaptic() {} }, './theme': { colors: {}, font: {}, radii: {}, type: {} }, '../chat-model': model,
  });
  const labels = [];
  (function visit(n) {
    if (!n || typeof n !== 'object') return;
    if (typeof n.type === 'function') return visit(n.type(n.props));
    if (n.props?.accessibilityLabel && n.props?.accessibilityRole === 'button') labels.push(n.props.accessibilityLabel);
    for (const c of [n.props?.children].flat(Infinity)) visit(c);
  })(ApprovalCard({ approval, respond: async () => {}, onEdit: () => {} }));
  return labels;
}

test('a once/deny prompt (protected AGENTS.md write) shows no "Allow for this chat" or "Always allow"', () => {
  const labels = renderCard({ runId: 'r', requestId: 'p', generation: 0, title: 'Protected agent-instruction file', detail: '<write to AGENTS.md>', choices: ['once', 'deny'] });
  assert.deepEqual(labels, ['Deny', 'Edit', 'Allow']);
});

test('a prompt offering every choice still shows all four answers', () => {
  const labels = renderCard({ runId: 'r', requestId: 'p', generation: 0, title: 'rm -rf build', choices: ['once', 'session', 'always', 'deny'] });
  assert.deepEqual(labels, ['Deny', 'Edit', 'Allow', 'Allow for this chat', 'Always allow']);
});

test('an empty or all-unknown choices list still offers Allow and Deny', () => {
  assert.deepEqual(approvalOf(ev('approval.request', { run_id: 'r', prompt_id: 'p', choices: [] })).choices, ['once', 'deny']);
  assert.deepEqual(approvalOf(ev('approval.request', { run_id: 'r', prompt_id: 'p', choices: ['approve_v2'] })).choices, ['once', 'deny']);
});

test('a blank description never becomes a blank title', () => {
  const a = approvalOf(ev('approval.request', { run_id: 'r', prompt_id: 'p', kind: 'approval', command: 'rm -rf build', description: '', choices: ['once', 'deny'] }));
  assert.equal(a.title, 'Approval needed');
  assert.equal(a.detail, 'rm -rf build');
});

test('settled clears a card on an earlier sealed segment of the same reply', () => {
  const req = approvalOf(ev('approval.request', { run_id: 'r1', prompt_id: 'p1', execution_generation: 1, choices: ['once', 'deny'] }));
  let id = 0; const fresh = () => `f${++id}`;
  let turns = [{ ...model.initialTurn('a'), runId: 'r1' }];
  turns = model.applyStream(turns, 'a', [{ type: 'delta', text: 'Working' }, { type: 'approval', approval: req }], fresh);
  // A tool starting after streamed text seals that segment (with its card) and opens a new one.
  turns = model.applyStream(turns, 'a', [{ type: 'tool', phase: 'started', tool: 'terminal' }], fresh);
  assert.equal(turns.length, 2);
  assert.ok(turns[0].approval, 'card is on the sealed segment');
  turns = model.applyStream(turns, 'a', [{ type: 'settled', requestId: 'p1', generation: 1 }], fresh);
  assert.ok(turns.every(t => !t.approval));
});

test('the approval notification is dismissed when the prompt settles or is answered', async () => {
  const dismissed = [];
  const client = { approve: async () => {} };
  const notify = { notifyApproval() {}, dismissApproval: (bot, turnId) => dismissed.push([bot.id, turnId]) };
  const s = app(client, false, notify);
  const bot = { id: 'b' };
  await s.ctx.send(bot, 'hi');
  const turnId = s.chats().b.turns.at(-1).id;
  s.emit({ type: 'settled', requestId: 'p0', generation: 0 });
  assert.deepEqual(dismissed, [['b', 'p0']]);
  s.emit({ type: 'approval', approval: { runId: 'r1', requestId: 'p1', generation: 0, title: 'x', choices: ['once', 'deny'] } });
  await s.ctx.approve(bot, turnId, 'once');
  assert.deepEqual(dismissed, [['b', 'p0'], ['b', 'p1']]);
});

test('a notification answer reaches a card on a later segment of the reply', async () => {
  const calls = [];
  const s = app({ approve: async (...args) => { calls.push(args); } });
  const bot = { id: 'b' };
  await s.ctx.send(bot, 'hi');
  const firstId = s.chats().b.turns.at(-1).id;
  s.emit({ type: 'run', runId: 'r1' });
  s.emit({ type: 'delta', text: 'Working' });
  s.emit({ type: 'tool', phase: 'started', tool: 'terminal' });   // seals the first segment
  s.emit({ type: 'approval', approval: { runId: 'r1', requestId: 'p9', generation: 2, title: 'x', choices: ['once', 'deny'] } });
  const cardTurn = s.chats().b.turns.find(t => t.approval);
  assert.notEqual(cardTurn.id, firstId, 'card is on a later segment');
  await s.ctx.approve(bot, firstId, 'once', 'p9');                 // what a notification tap sends
  assert.deepEqual(calls, [['r1', 'p9', 2, 'once']]);
  assert.ok(s.chats().b.turns.every(t => !t.approval));
});
