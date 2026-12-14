// App-state wiring of the shared Bot Chat mirror (src/app-state.tsx): mirror events reach the chat,
// a history reload the mirror asks for while the phone's own turn runs waits for that turn (finished or
// failed), and a final refusal leaves a note. Real mirror-turns/history-turns; React and the backend faked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const ts = createRequire(import.meta.url)('typescript');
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
execSync('./node_modules/.bin/esbuild src/mirror-turns.ts --bundle --format=esm --platform=node --outfile=node_modules/.cache/poc-shared-chat/app-mirror-turns.mjs --log-level=error');
execSync('./node_modules/.bin/esbuild src/history-turns.ts --bundle --format=esm --platform=node --outfile=node_modules/.cache/poc-shared-chat/app-history-turns.mjs --log-level=error');
const mirrorTurns = await import('../node_modules/.cache/poc-shared-chat/app-mirror-turns.mjs');
const historyTurns = await import('../node_modules/.cache/poc-shared-chat/app-history-turns.mjs');
const model = load('src/chat-model.ts');
const pause = (ms = 10) => new Promise(r => setTimeout(r, ms));
const bot = { id: 'b1', profile: 'p1', name: 'B' };

function app({ botChatSession = async () => 's1', streamTurn } = {}) {
  let chats = {}, stateIndex = 0, mirror, gate = null;
  const messages = [];
  const client = {
    streamTurn: streamTurn ?? (() => () => {}),
    messages: async (sid) => { messages.push(sid); if (gate) { const g = gate; gate = null; await g; } return { messages: [{ id: 1, role: 'user', content: 'from desktop', timestamp: 1 }, { id: 2, role: 'assistant', content: 'stored', timestamp: 2 }] }; },
  };
  const backend = { chat: () => client, botChatSession, watchBotChat: async (b, cb) => { mirror = cb; return { close() {}, pause() {}, resume() {} }; } };
  const noop = () => {};
  const hooks = { live: { get: () => ({ chats }) }, EMPTY: { turns: [], busy: false },
    setChats: f => { chats = f(chats); }, setPreview: noop, setUnread: noop, setHappy: noop, setReactions: noop,
    touch: noop, nextId: (() => { let i = 0; return (p = 'a') => `${p}${++i}`; })(), raf: f => f(),
    retryReason: () => null, plain: s => s, syncChatState: async () => {}, AppCtx: { Provider: 'Provider' } };
  const jsx = (type, props) => ({ type, props });
  // useState order in AppProvider: ready, config, demo, bots, ...
  const states = { 1: {}, 3: [bot] };
  const module = load('src/app-state.tsx', {
    react: { useState: initial => [Object.hasOwn(states, stateIndex) ? states[stateIndex++] : (stateIndex++, initial), noop], useRef: v => ({ current: v }), useCallback: f => f, useMemo: f => f(), useEffect: noop },
    'react/jsx-runtime': { jsx, jsxs: jsx }, 'react-native': { AppState: {} },
    './backend': {}, './chat-tools': { buildInput: x => x }, './notify': { notifyApproval: noop, dismissApproval: noop, notifyDone: noop }, './chat-model': model,
    './run-stream': { newRunKey: () => 'key' }, './ui/haptics': {}, './config': {},
    './demo-backend': { DemoBackend: class {} }, './live-backend': { LiveBackend: class { constructor() { return backend; } } },
    './secure': {}, './notices': {}, './history-turns': historyTurns, './mirror-turns': mirrorTurns, './files': {}, './slash': {}, './app-state-hooks': hooks,
  });
  const ctx = module.AppProvider({ children: null }).props.value;
  return { ctx, chats: () => chats, mirror: (e) => mirror(e), messages, gateMessages: (g) => { gate = g; } };
}

test('mirror events from another surface show as a labelled prompt and a streaming reply', async () => {
  const a = app();
  a.ctx.setActive(bot.id);
  await pause();
  a.mirror({ type: 'turn', admissionId: 'adm-d', text: 'hello', client: { kind: 'desktop' }, inFlight: false });
  a.mirror({ type: 'actions', admissionId: 'adm-d', actions: [{ type: 'delta', text: 'Hi' }] });
  const turns = a.chats().b1.turns;
  assert.deepEqual(turns.map(t => [t.id, t.role, t.via ?? t.text]), [['mu-adm-d', 'user', 'Desktop'], ['m-adm-d', 'assistant', 'Hi']]);
});

test('a reload the mirror asks for during the phone\'s own turn runs after that turn fails', async () => {
  let reject;
  let calls = 0;
  const a = app({ botChatSession: () => (calls++ ? Promise.resolve('s1') : new Promise((_, r) => { reject = r; })) });
  a.ctx.setActive(bot.id);
  await pause();
  const sent = a.ctx.send(bot, 'mine');
  await pause();
  assert.equal(a.chats().b1.busy, true);
  a.mirror({ type: 'resync' });
  await pause();
  assert.equal(a.messages.length, 0, 'deferred while the phone\'s turn runs');
  reject(new Error('lookup failed'));
  await sent.catch(() => {});
  await pause(20);
  assert.equal(a.messages.length, 1, 'the deferred reload ran after the failure');
  assert.ok(a.chats().b1.turns.some(t => t.text === 'stored'));
});

test('a reload that returns after the chat changed is not applied over it; it reads history again', async () => {
  const a = app();
  a.ctx.setActive(bot.id);
  await pause();
  a.mirror({ type: 'turn', admissionId: 'adm-d', text: 'hello', client: { kind: 'desktop' }, inFlight: false });
  let release; const gate = new Promise(r => { release = r; });
  a.gateMessages(gate);
  a.mirror({ type: 'resync' });
  await pause();
  a.mirror({ type: 'actions', admissionId: 'adm-d', actions: [{ type: 'final', text: 'fresh reply' }, { type: 'done', status: 'completed' }] });
  release();
  await pause(30);
  assert.ok(a.messages.length >= 2, 'read again after the stale result');
});

test('a final refusal leaves a note, and a later reload keeps it', async () => {
  const a = app();
  a.ctx.setActive(bot.id);
  await pause();
  a.mirror({ type: 'refused', reason: 'not_bot_chat', message: 'gone' });
  const note = a.chats().b1.turns.at(-1);
  assert.match(note.error, /Live updates stopped: gone/);
  const merged = mirrorTurns.mergeHistory([], a.chats().b1.turns);
  assert.ok(merged.some(t => t.id === note.id));
});
