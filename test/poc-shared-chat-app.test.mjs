// App-state wiring of the shared Bot Chat (src/app-state.tsx): one connection per open chat (opened on
// setActive, kept while the phone's own turn runs, closed after), sends and controls on it, its events
// through the real chat-sync reducer, history merged by id. React and the backend are faked.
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
// Fixed command strings (no input): bundle the TypeScript sources for node.
execSync('./node_modules/.bin/esbuild src/chat-sync.ts --bundle --format=esm --platform=node --outfile=node_modules/.cache/poc-shared-chat/app-chat-sync.mjs --log-level=error');
execSync('./node_modules/.bin/esbuild src/history-turns.ts --bundle --format=esm --platform=node --outfile=node_modules/.cache/poc-shared-chat/app-history-turns.mjs --log-level=error');
const chatSync = await import('../node_modules/.cache/poc-shared-chat/app-chat-sync.mjs');
const historyTurns = await import('../node_modules/.cache/poc-shared-chat/app-history-turns.mjs');
const model = load('src/chat-model.ts');
const pause = (ms = 10) => new Promise(r => setTimeout(r, ms));
const bot = { id: 'b1', profile: 'p1', name: 'B' };
const row = (adm, text = 'from desktop') => ({ admission_id: adm, input_id: `desk-${adm}`, text, status: 'started', execution_generation: 6, client: { kind: 'desktop' } });
const frame = (type, payload, adm, seq) => ({ type: 'frame', ev: { type, session_id: 's1', payload, admission_id: adm, execution_generation: 6, seq } });

function app({ openBotChat, history = [{ id: 1, role: 'user', content: 'from desktop', timestamp: 1 }, { id: 2, role: 'assistant', content: 'stored', timestamp: 2 }] } = {}) {
  let chats = {}, stateIndex = 0, gate = null;
  const messages = [], handles = [], hosts = [], streamed = [];
  const client = {
    streamTurn: (...a) => { streamed.push(a); return () => {}; },
    messages: async (sid) => { messages.push(sid); if (gate) { const g = gate; gate = null; await g; } return { messages: typeof history === 'function' ? history() : history }; },
  };
  const handle = () => {
    const h = { calls: [], closed: false };
    for (const m of ['send', 'approve', 'clarify', 'stop', 'steer', 'background']) h[m] = (...a) => { h.calls.push([m, ...a]); return Promise.resolve({}); };
    h.send = (...a) => { h.calls.push(['send', ...a]); };
    h.close = () => { h.closed = true; };
    return h;
  };
  const backend = { chat: () => client, botChatSession: async () => 's1',
    openBotChat: openBotChat ?? (async (b, host) => { hosts.push(host); const h = handle(); handles.push(h); return h; }) };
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
    './backend': {}, './chat-tools': { buildInput: x => x, runningTurn: t => [...t].reverse().find(x => x.role === 'assistant' && x.status === 'streaming'), canSteer: t => !!t?.runId }, './notify': { notifyApproval: noop, dismissApproval: noop, notifyDone: noop }, './chat-model': model,
    './run-stream': { newRunKey: () => 'key' }, './ui/haptics': { doneHaptic: noop }, './config': {},
    './demo-backend': { DemoBackend: class {} }, './live-backend': { LiveBackend: class { constructor() { return backend; } } },
    './secure': {}, './notices': {}, './history-turns': historyTurns, './chat-sync': chatSync, './files': {}, './slash': {}, './app-state-hooks': hooks,
  });
  const ctx = module.AppProvider({ children: null }).props.value;
  return { ctx, chats: () => chats, emit: (ev) => hosts.at(-1).dispatch(ev), handles, hosts, messages, streamed, gateMessages: (g) => { gate = g; } };
}

test('opening the chat opens its one connection; another surface\'s turn shows through the reducer', async () => {
  const a = app();
  a.ctx.setActive(bot.id);
  await pause();
  assert.equal(a.handles.length, 1);
  a.emit({ type: 'attached', snapshot: { session_id: 's1', pending: [] }, fresh: true, gap: false });
  a.emit(frame('session.info', { pending: [row('adm-d', 'hello')] }, undefined, 1));
  a.emit(frame('message.start', {}, 'adm-d', 2));
  a.emit(frame('message.delta', { text: 'Hi' }, 'adm-d', 3));
  assert.deepEqual(a.chats().b1.turns.map(t => [t.id, t.role, t.via ?? t.text]), [['mu-adm-d', 'user', 'Desktop'], ['m-adm-d', 'assistant', 'Hi']]);
  assert.equal(a.chats().b1.busy, false);
});

test('the phone\'s send goes over the chat\'s connection, never a stream of its own', async () => {
  const a = app();
  a.ctx.setActive(bot.id);
  await pause();
  await a.ctx.send(bot, 'mine');
  const h = a.handles[0];
  const send = h.calls.find(c => c[0] === 'send');
  const reply = a.chats().b1.turns.find(t => t.role === 'assistant');
  assert.deepEqual(send.slice(1), [reply.id, 'mine', 'key']);
  assert.equal(a.streamed.length, 0);
  assert.equal(a.chats().b1.busy, true);
  a.emit({ type: 'submit', turnId: reply.id, key: 'key' });
  a.emit({ type: 'admitted', turnId: reply.id, receipt: { admission_id: 'adm-p', status: 'started', execution_generation: 5 } });
  a.emit({ type: 'frame', ev: { type: 'message.complete', session_id: 's1', payload: { text: 'done', status: 'complete' }, admission_id: 'adm-p', execution_generation: 5, seq: 9 } });
  assert.equal(a.chats().b1.turns.at(-1).text, 'done');
  assert.equal(a.chats().b1.busy, false);
});

test('leaving the chat closes its connection, unless the phone\'s own turn still runs: then it closes after', async () => {
  const a = app();
  a.ctx.setActive(bot.id);
  await pause();
  a.ctx.setActive(null);
  assert.equal(a.handles[0].closed, true);
  a.ctx.setActive(bot.id);
  await pause();
  await a.ctx.send(bot, 'mine');
  const reply = a.chats().b1.turns.find(t => t.role === 'assistant');
  a.emit({ type: 'submit', turnId: reply.id, key: 'key' });
  a.emit({ type: 'admitted', turnId: reply.id, receipt: { admission_id: 'adm-p', status: 'started', execution_generation: 5 } });
  a.ctx.setActive(null);
  assert.equal(a.handles[1].closed, false, 'kept for the running turn');
  a.emit({ type: 'frame', ev: { type: 'message.complete', session_id: 's1', payload: { text: 'done', status: 'complete' }, admission_id: 'adm-p', execution_generation: 5, seq: 9 } });
  await pause();
  assert.equal(a.handles[1].closed, true);
});

test('answers, Stop and Steer go over the connection, which is held open for them', async () => {
  const a = app();
  a.ctx.setActive(bot.id);
  await pause();
  a.emit(frame('session.info', { pending: [row('adm-d')] }, undefined, 1));
  a.emit(frame('message.start', {}, 'adm-d', 2));
  a.emit(frame('approval.request', { kind: 'approval', prompt_id: 'p-1', execution_generation: 6, command: 'x', choices: ['once', 'deny'] }, 'adm-d', 3));
  await a.ctx.approve(bot, 'm-adm-d', 'once');
  await a.ctx.steer(bot, 'more');
  await a.ctx.stop(bot);
  assert.deepEqual(a.handles[0].calls.filter(c => c[0] !== 'background').map(c => c.slice(0, 2)), [['approve', 'adm-d'], ['steer', 'adm-d'], ['stop', 'adm-d']]);
});

test('a history reload during the phone\'s own turn merges by id: the running turn stays, nothing waits', async () => {
  const a = app();
  a.ctx.setActive(bot.id);
  await pause();
  await a.ctx.send(bot, 'mine');
  const reply = a.chats().b1.turns.find(t => t.role === 'assistant');
  a.emit({ type: 'submit', turnId: reply.id, key: 'key' });
  a.emit({ type: 'attached', snapshot: { session_id: 's1', pending: [] }, fresh: false, gap: true }); // asks for history
  await pause(20);
  assert.equal(a.messages.length, 1);
  assert.deepEqual(a.chats().b1.turns.map(t => t.id).slice(0, 2), ['hb1:1', 'hb1:2']);
  assert.ok(a.chats().b1.turns.some(t => t.id === reply.id && t.status === 'streaming'));
  assert.equal(a.chats().b1.busy, true);
});

test('a history read that comes back after a mirrored reply finished keeps that reply (lagging history)', async () => {
  const a = app({ history: [] });
  a.ctx.setActive(bot.id);
  await pause();
  a.emit(frame('session.info', { pending: [row('adm-d', 'q')] }, undefined, 1));
  a.emit(frame('message.start', {}, 'adm-d', 2));
  let release; a.gateMessages(new Promise(r => { release = r; }));
  a.emit({ type: 'attached', snapshot: { session_id: 's1', pending: [row('adm-d', 'q')] }, fresh: false, gap: true });
  await pause();
  a.emit(frame('message.complete', { text: 'fresh reply', status: 'complete' }, 'adm-d', 3));
  release();
  await pause(20);
  const kept = a.chats().b1.turns.find(t => t.id === 'm-adm-d');
  assert.equal(kept?.text, 'fresh reply');
  assert.equal(kept.status, 'completed');
});

test('a final refusal leaves a note, and a later reload keeps it', async () => {
  const a = app();
  a.ctx.setActive(bot.id);
  await pause();
  a.emit({ type: 'refused', reason: 'not_bot_chat', message: 'gone' });
  const note = a.chats().b1.turns.at(-1);
  assert.match(note.error, /Live updates stopped: gone/);
  await a.ctx.syncChat(bot);
  assert.ok(a.chats().b1.turns.some(t => t.id === note.id));
  // Reopening the chat tries once more: a new connection, not the refused one.
  a.handles[0].closed = true;
  a.ctx.setActive(null); a.ctx.setActive(bot.id);
  await pause();
  assert.equal(a.handles.length, 2);
});

test('a Bot Chat the phone can\'t open (profile outside the bridge scope) fails the send with the reason, nothing else', async () => {
  const err = Object.assign(new Error('The bridge doesn\'t allow the "p1" profile'), { status: 403, code: 'profile_denied' });
  const a = app({ openBotChat: async () => { throw err; } });
  await a.ctx.send(bot, 'hello');
  const reply = a.chats().b1.turns.find(t => t.role === 'assistant');
  assert.equal(reply.status, 'failed');
  assert.match(reply.error, /doesn't allow the "p1" profile/);
  assert.equal(reply.errorCode, 'profile_denied');
  assert.equal(a.streamed.length, 0, 'no API-server turn instead');
  assert.equal(a.chats().b1.busy, false);
});

test('an API-server chat (no shared Bot Chat) still streams its turn as before', async () => {
  const a = app({ openBotChat: async () => null });
  a.ctx.setActive(bot.id);
  await pause();
  await a.ctx.send(bot, 'hello');
  assert.equal(a.streamed.length, 1);
});

test('a shared turn lost as connection_lost is not settled from history by its prompt text (an older identical prompt)', async () => {
  const a = app({ history: [{ id: 1, role: 'user', content: 'continue', timestamp: 1 }, { id: 2, role: 'assistant', content: 'an old answer', timestamp: 2 }] });
  a.ctx.setActive(bot.id);
  await pause();
  await a.ctx.syncChat(bot); // the chat knows its session
  await a.ctx.send(bot, 'continue');
  const reply = a.chats().b1.turns.find(t => t.role === 'assistant' && t.status === 'streaming');
  a.emit({ type: 'submit', turnId: reply.id, key: 'key' });
  a.emit({ type: 'lost', error: 'gone' });
  await pause(20);
  const t = a.chats().b1.turns.find(x => x.id === reply.id);
  assert.deepEqual([t.status, t.errorCode, t.text], ['failed', 'connection_lost', '']);
});

test('a send made before the first history load arrives still gets the scrollback', async () => {
  const a = app();
  let release; a.gateMessages(new Promise(r => { release = r; }));
  const load = a.ctx.loadChat(bot);
  await pause();
  await a.ctx.send(bot, 'early');
  release();
  await load;
  const ids = a.chats().b1.turns.map(t => t.id);
  assert.deepEqual(ids.slice(0, 2), ['hb1:1', 'hb1:2']);
  assert.ok(a.chats().b1.turns.some(t => t.text === 'early'));
});

test('a turn that ends between the open\'s history read and the connection\'s attach is read from history once attached', async () => {
  let rows = [];
  const a = app({ history: () => rows });
  a.ctx.setActive(bot.id);
  await a.ctx.loadChat(bot); // the open's read: the Desktop turn hasn't finished yet
  assert.deepEqual(a.chats().b1.turns, []);
  // It finishes before the attach is answered: its frames are at or below the snapshot's last_sequence
  // (never replayed to a fresh attach) and the snapshot no longer lists it.
  rows = [{ id: 1, role: 'user', content: 'from desktop', timestamp: 1 }, { id: 2, role: 'assistant', content: 'stored', timestamp: 2 }];
  a.emit({ type: 'attached', snapshot: { session_id: 's1', pending: [], last_sequence: 9 }, fresh: true, gap: false });
  await pause(20);
  assert.deepEqual(a.chats().b1.turns.map(t => [t.id, t.text]), [['hb1:1', 'from desktop'], ['hb1:2', 'stored']]);
  assert.equal(a.messages.length, 2, 'one more read, after the attach');
  // A re-attach that replayed what it missed reads nothing more.
  a.emit({ type: 'attached', snapshot: { session_id: 's1', pending: [], last_sequence: 9 }, fresh: false, gap: false });
  await pause(20);
  assert.equal(a.messages.length, 2);
});

/** React hooks that keep their state across renders and run changed effects with their cleanups (as React
 *  does on a re-render): the app can be rendered, given a new config (a settings save) and rendered again. */
function hookRuntime(seed) {
  const slots = [], pending = [];
  let k = 0, s = 0;
  const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
  const react = {
    useState: (init) => { const i = k++, j = s++; if (Object.hasOwn(seed, j)) slots[i] = seed[j]; else if (!(i in slots)) slots[i] = init; return [slots[i], () => {}]; },
    useRef: (v) => { const i = k++; if (!(i in slots)) slots[i] = { current: v }; return slots[i]; },
    useMemo: (f, deps) => { const i = k++; if (!slots[i] || !same(slots[i].deps, deps)) slots[i] = { v: f(), deps }; return slots[i].v; },
    useCallback: (f, deps) => react.useMemo(() => f, deps),
    useEffect: (f, deps) => { const i = k++; const prev = slots[i]; if (prev && same(prev.deps, deps)) return; pending.push({ i, f, deps, cleanup: prev?.cleanup }); },
  };
  const render = (fn) => {
    k = 0; s = 0;
    const out = fn();
    const run = pending.splice(0);
    for (const e of run) e.cleanup?.();
    for (const e of run) slots[e.i] = { deps: e.deps, cleanup: e.f() };
    return out;
  };
  return { react, seed, render };
}

test('a backend change while a chat\'s connection is still opening: it is closed as it opens, never kept or used', async () => {
  const opened = [];
  const client = { streamTurn: () => () => {}, messages: async () => ({ messages: [] }) };
  const backend = (name, ready) => ({ name, chat: () => client, botChatSession: async () => 's1', listBots: async () => [bot],
    openBotChat: async () => {
      await ready;
      const h = { name, calls: [], closed: false, close() { h.closed = true; } };
      for (const m of ['send', 'approve', 'clarify', 'stop', 'steer', 'background']) h[m] = (...a) => { h.calls.push([m, ...a]); return m === 'send' ? undefined : Promise.resolve({}); };
      opened.push(h);
      return h;
    } });
  let release; const slow = new Promise(r => { release = r; });
  const A = backend('A', slow), B = backend('B', null);
  let chats = {};
  const noop = () => {};
  const hooks = { live: { get: () => ({ chats }) }, EMPTY: { turns: [], busy: false }, setChats: f => { chats = f(chats); }, setPreview: noop, setUnread: noop, setHappy: noop, setReactions: noop,
    touch: noop, nextId: (() => { let i = 0; return (p = 'a') => `${p}${++i}`; })(), raf: f => f(), retryReason: () => null, plain: s => s, syncChatState: async () => {}, AppCtx: { Provider: 'Provider' } };
  // useState order in AppProvider: ready, config, demo, bots, ...; the config names its backend.
  const rt = hookRuntime({ 1: { backend: A }, 3: [bot] });
  const jsx = (type, props) => ({ type, props });
  const module = load('src/app-state.tsx', {
    react: rt.react, 'react/jsx-runtime': { jsx, jsxs: jsx }, 'react-native': { AppState: {} },
    './backend': {}, './chat-tools': { buildInput: x => x, runningTurn: () => undefined, canSteer: () => false }, './notify': { notifyApproval: noop, dismissApproval: noop, notifyDone: noop }, './chat-model': model,
    './run-stream': { newRunKey: () => 'key' }, './ui/haptics': { doneHaptic: noop }, './config': { loadConfig: async () => null },
    './demo-backend': { DemoBackend: class {} }, './live-backend': { LiveBackend: class { constructor(cfg) { return cfg.backend; } } },
    './secure': { getItem: async () => null }, './notices': {}, './history-turns': historyTurns, './chat-sync': chatSync, './files': {}, './slash': {}, './app-state-hooks': hooks,
  });
  const render = () => rt.render(() => module.AppProvider({ children: null }).props.value);
  const before = render();
  before.setActive(bot.id); // the chat opens; its connection is still opening on backend A
  await pause();
  rt.seed[1] = { backend: B }; // Settings saved: a new backend
  const after = render();
  release(); // A's connection opens only now
  await pause();
  const hA = opened.find(h => h.name === 'A');
  assert.equal(hA?.closed, true, 'closed as it opens');
  await after.send(bot, 'hi');
  assert.deepEqual(hA.calls.filter(c => c[0] === 'send'), [], 'never used');
  assert.ok(opened.some(h => h.name === 'B' && h.calls.some(c => c[0] === 'send')), 'the send goes over the new backend\'s connection');
});
