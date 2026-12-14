// The shared Bot Chat's sync reducer (src/chat-sync.ts): one pure function owns how a chat changes on
// gateway events, the phone's own sends, attaches, connection status and history reloads. No sockets here;
// test/poc-bot-chat-connection.test.mjs drives the same reducer through the real connection.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
execSync('./node_modules/.bin/esbuild src/chat-sync.ts --bundle --format=esm --platform=node --outfile=node_modules/.cache/poc-shared-chat/chat-sync.mjs --log-level=error');
const { reduceChat, mergeHistory, mirrorLabel, generationOf, ownRunning, ownUnsettled } = await import('../node_modules/.cache/poc-shared-chat/chat-sync.mjs');

const DESKTOP = { name: 'hermes-desktop', kind: 'desktop' };
/** A chat driven by reducer events; `effects` collects what the app would do. */
function chat(turns = []) {
  let n = 0, seq = 0;
  const c = { state: { turns, busy: false }, effects: [] };
  c.on = (ev) => { const r = reduceChat(c.state, ev, () => `x${n++}`, 1000); c.state = r.chat; c.effects.push(...r.effects); return r.effects; };
  c.frame = (type, payload = {}, stamp = {}) => c.on({ type: 'frame', ev: { type, session_id: 'S', payload, seq: ++seq, replay_epoch: 'e1', ...stamp } });
  c.row = (adm, extra = {}) => ({ admission_id: adm, input_id: `desk-${adm}`, text: 'deploy', status: 'started', execution_generation: 6, client: DESKTOP, automation: false, display_kind: null, ...extra });
  c.info = (...rows) => c.frame('session.info', { pending: rows });
  c.turns = () => c.state.turns;
  c.ids = () => c.state.turns.map(t => t.id);
  c.find = (id) => c.state.turns.find(t => t.id === id);
  c.attach = (snapshot = {}, extra = {}) => c.on({ type: 'attached', snapshot: { session_id: 'S', replay_epoch: 'e1', last_sequence: seq, pending: [], prompts: [], ...snapshot }, fresh: false, gap: false, ...extra });
  return c;
}
const st = (adm, gen = 6) => ({ admission_id: adm, execution_generation: gen });
const mine = (c, id = 'a1', key = 'k1', text = 'mine') => {
  c.state = { ...c.state, turns: [...c.state.turns, { id: `u-${id}`, role: 'user', text }, { id, role: 'assistant', text: '', steps: [], status: 'streaming', prompt: text, key }] };
  c.on({ type: 'submit', turnId: id, key });
};
const history = [{ id: 'h1', role: 'user', text: 'earlier' }, { id: 'h2', role: 'assistant', text: 'reply', steps: [], status: 'completed' }];

test('another surface\'s turn: labelled prompt, streaming reply, tool steps, completion; late frames change nothing', () => {
  const c = chat([...history]);
  c.attach({}, { fresh: true });
  c.info(c.row('adm-d'));
  c.frame('message.start', {}, st('adm-d'));
  c.frame('message.delta', { text: 'Desk' }, st('adm-d'));
  c.frame('tool.start', { name: 'terminal', preview: 'make' }, st('adm-d'));
  c.frame('tool.complete', { name: 'terminal', summary: 'ok' }, st('adm-d'));
  c.frame('message.delta', { text: 'top' }, st('adm-d'));
  assert.deepEqual(c.ids().slice(2, 4), ['mu-adm-d', 'm-adm-d']);
  assert.deepEqual(c.find('mu-adm-d'), { id: 'mu-adm-d', role: 'user', text: 'deploy', at: 1000, via: 'Desktop', mirrorOf: 'adm-d' });
  assert.equal(c.state.busy, false, 'another surface\'s turn never makes the phone busy');
  c.frame('message.complete', { text: 'Desktop done', status: 'complete' }, st('adm-d'));
  const reply = c.turns().filter(t => t.runId === 'adm-d');
  assert.equal(reply.at(-1).text, 'Desktop done');
  assert.ok(reply.every(t => t.status === 'completed'));
  assert.deepEqual(c.effects.filter(e => e.type === 'done').map(e => [e.turnId, e.own, e.status]), [['m-adm-d', false, 'completed']]);
  const before = c.turns();
  c.frame('message.delta', { text: 'late' }, st('adm-d'));
  assert.equal(c.turns(), before);
});

test('automation and hidden turns show their reply without inventing a user message; frames before the row wait for it', () => {
  const c = chat([...history]);
  c.info(c.row('adm-a', { automation: true }), c.row('adm-h', { display_kind: 'hidden' }));
  c.frame('message.start', {}, st('adm-a')); c.frame('message.start', {}, st('adm-h'));
  assert.deepEqual(c.ids().slice(2), ['m-adm-a', 'm-adm-h']);
  c.frame('message.start', {}, st('adm-late')); c.frame('message.delta', { text: 'Hi' }, st('adm-late'));
  assert.ok(!c.find('m-adm-late'), 'held until its row says whose it is');
  c.info(c.row('adm-late', { client: { kind: 'tui' } }));
  assert.equal(c.find('m-adm-late').text, 'Hi');
  assert.equal(c.find('mu-adm-late').via, 'TUI');
});

test('own-turn dedupe: the phone\'s send is never mirrored, whether its row, its frames or its receipt comes first', () => {
  for (const order of ['row-first', 'frames-first', 'receipt-first']) {
    const c = chat([...history]);
    mine(c);
    const row = c.row('adm-p', { input_id: 'k1', client: { name: 'hermione-android', kind: 'mobile' }, text: 'mine' });
    const receipt = { admission_id: 'adm-p', status: 'started', execution_generation: 5 };
    if (order === 'row-first') c.info(row);
    if (order === 'receipt-first') c.on({ type: 'admitted', turnId: 'a1', receipt });
    c.frame('message.start', {}, st('adm-p', 5));
    c.frame('message.delta', { text: 'Hel' }, st('adm-p', 5));
    if (order === 'frames-first') { assert.equal(c.find('a1').text, '', 'held: whose it is is not known yet'); c.on({ type: 'admitted', turnId: 'a1', receipt }); }
    if (order === 'row-first') c.on({ type: 'admitted', turnId: 'a1', receipt });
    if (order === 'receipt-first') c.info(row);
    c.frame('message.delta', { text: 'lo' }, st('adm-p', 5));
    assert.ok(!c.turns().some(t => t.mirrored || t.mirrorOf), order);
    assert.equal(c.find('a1').text, 'Hello', order);
    assert.equal(c.find('a1').runId, 'adm-p', order);
    assert.equal(c.state.busy, true);
    c.frame('message.complete', { text: 'Hello', status: 'complete' }, st('adm-p', 5));
    assert.equal(c.state.busy, false);
    assert.deepEqual(c.effects.filter(e => e.type === 'done').map(e => [e.turnId, e.own]), [['a1', true]], order);
  }
});

test('a fast own turn that completes before its receipt is kept, not read back from history', () => {
  const c = chat([...history]);
  mine(c);
  c.frame('message.start', {}, st('adm-p', 5));
  c.frame('message.complete', { text: 'quick', status: 'complete' }, st('adm-p', 5));
  assert.ok(!c.effects.some(e => e.type === 'loadHistory'));
  c.on({ type: 'admitted', turnId: 'a1', receipt: { admission_id: 'adm-p', status: 'started', execution_generation: 5 } });
  assert.equal(c.find('a1').text, 'quick');
  assert.equal(c.find('a1').status, 'completed');
});

test('a frame that arrives without an admission id goes to the running turn of its generation', () => {
  const c = chat([...history]);
  mine(c);
  c.on({ type: 'admitted', turnId: 'a1', receipt: { admission_id: 'adm-p', status: 'started', execution_generation: 5 } });
  c.frame('message.delta', { text: 'by generation' }, { execution_generation: 5 });
  assert.equal(c.find('a1').text, 'by generation');
});

test('reconnect with replay: replayed frames continue the turns; only the first attach reads history', () => {
  const c = chat([...history]);
  const reloads = () => c.effects.filter(e => e.type === 'loadHistory').length;
  c.attach({}, { fresh: true });
  assert.equal(reloads(), 1, 'a fresh attach reads history once (a turn may have ended since the open\'s read)');
  c.info(c.row('adm-n'));
  c.frame('message.start', {}, st('adm-n')); c.frame('message.delta', { text: 'A' }, st('adm-n'));
  c.on({ type: 'status', status: 'reconnecting' });
  c.frame('message.delta', { text: 'B' }, st('adm-n')); // replayed
  c.attach({ pending: [c.row('adm-n')] }); // not fresh, no gap
  c.on({ type: 'status', status: 'live' });
  c.frame('message.delta', { text: 'C' }, st('adm-n'));
  assert.equal(c.find('m-adm-n').text, 'ABC');
  assert.equal(reloads(), 1, 'the replayed re-attach reads nothing');
  assert.equal(c.turns().filter(t => t.id === 'mu-adm-n').length, 1);
});

test('reconnect without replay: turns that ended while away end, running ones continue, history is reloaded and merged', () => {
  const c = chat([...history]);
  c.info(c.row('adm-gone'), c.row('adm-still'));
  c.frame('message.start', {}, st('adm-gone')); c.frame('message.delta', { text: 'half' }, st('adm-gone'));
  c.frame('message.start', {}, st('adm-still')); c.frame('message.delta', { text: 'run' }, st('adm-still'));
  c.attach({ pending: [c.row('adm-still')] }, { gap: true });
  assert.equal(c.find('m-adm-gone').status, 'completed');
  assert.equal(c.find('m-adm-still').status, 'streaming');
  assert.ok(c.effects.some(e => e.type === 'loadHistory'));
  c.on({ type: 'history', turns: [...history, { id: 'h3', role: 'user', text: 'deploy' }, { id: 'h4', role: 'assistant', text: 'whole reply', steps: [], status: 'completed', prompt: 'deploy' }, { id: 'h5', role: 'user', text: 'deploy' }] });
  // The ended turn takes its stored form; the running one stays after history, without repeating its prompt.
  // Stored rows keep the ids the chat showed them under (reactions stay).
  assert.deepEqual(c.ids(), ['h1', 'h2', 'mu-adm-gone', 'h4', 'mu-adm-still', 'm-adm-still']);
  c.frame('message.delta', { text: 'ning' }, st('adm-still'));
  assert.equal(c.find('m-adm-still').text, 'running');
});

test('mid-turn attach: a running turn is shown from the replay ring with its open prompts; a reopened chat is rebuilt, not doubled', () => {
  const ring = [
    { type: 'message.start', session_id: 'S', payload: {}, seq: 1, ...st('adm-r') },
    { type: 'message.delta', session_id: 'S', payload: { text: 'Hello ' }, seq: 2, ...st('adm-r') },
    { type: 'approval.request', session_id: 'S', payload: { kind: 'approval', prompt_id: 'p-1', execution_generation: 6, command: 'x', choices: ['once', 'deny'] }, seq: 3, ...st('adm-r') },
    { type: 'message.delta', session_id: 'S', payload: { text: 'wor' }, seq: 4, ...st('adm-r') },
  ];
  const c = chat([...history]);
  const snap = { last_sequence: 4, pending: [chat().row('adm-r', { text: 'long job' })], prompts: [{ kind: 'approval', prompt_id: 'p-1', execution_generation: 6, command: 'x', choices: ['once', 'deny'] }] };
  c.attach(snap, { fresh: true, backfill: ring });
  assert.equal(c.find('m-adm-r').text, 'Hello wor');
  assert.equal(c.find('m-adm-r').approval.requestId, 'p-1');
  assert.equal(c.effects.filter(e => e.type === 'approval').length, 1, 'the open prompt is announced once (ring and snapshot agree)');
  // The chat is closed and reopened while the turn runs: a new connection attaches fresh again.
  c.attach(snap, { fresh: true, backfill: ring });
  assert.equal(c.turns().filter(t => t.runId === 'adm-r').map(t => t.text).join(''), 'Hello wor');
  assert.equal(c.effects.filter(e => e.type === 'approval').length, 1, 'not announced again');
  assert.deepEqual(c.ids().filter(id => id.includes('adm-r')), ['mu-adm-r', 'm-adm-r']);
});

test('approvals raised elsewhere show here; answered elsewhere, they clear here, live or after a gap', () => {
  const c = chat([...history]);
  c.info(c.row('adm-x'));
  c.frame('message.start', {}, st('adm-x'));
  c.frame('approval.request', { kind: 'approval', prompt_id: 'p-1', execution_generation: 6, command: 'make deploy', choices: ['once', 'deny'] }, st('adm-x'));
  const card = c.find('m-adm-x').approval;
  assert.deepEqual([card.runId, card.requestId, card.generation, card.detail], ['adm-x', 'p-1', 6, 'make deploy']);
  assert.deepEqual(c.effects.filter(e => e.type === 'approval').map(e => e.turnId), ['m-adm-x']);
  c.frame('approval.settled', { prompt_id: 'p-1', execution_generation: 6 }, st('adm-x')); // answered on Desktop
  assert.equal(c.find('m-adm-x').approval, undefined);
  assert.ok(c.effects.some(e => e.type === 'settled' && e.requestId === 'p-1'), 'a leftover notification is dismissed');
  // While the phone was away: p-2 was asked and answered, p-3 asked. Only p-3 shows.
  c.frame('approval.request', { kind: 'approval', prompt_id: 'p-2', execution_generation: 6, command: 'y' }, st('adm-x'));
  c.attach({ pending: [c.row('adm-x')], prompts: [{ kind: 'clarify', prompt_id: 'p-3', execution_generation: 6, question: 'Which?', choices: ['a'] }] }, { gap: true });
  const shown = c.turns().filter(t => t.runId === 'adm-x' && t.approval).map(t => t.approval.requestId);
  assert.deepEqual(shown, ['p-3']);
  assert.equal(c.find('m-adm-x').status, 'streaming');
});

test('a queued own turn (no generation yet) never takes another turn\'s open prompts', () => {
  const c = chat([...history]);
  mine(c);
  c.on({ type: 'admitted', turnId: 'a1', receipt: { admission_id: 'adm-q', status: 'queued' } });
  c.attach({ pending: [c.row('adm-desk'), c.row('adm-q', { input_id: 'k1', status: 'queued', execution_generation: undefined })],
    prompts: [{ kind: 'approval', prompt_id: 'p-desk', execution_generation: 6, command: 'x' }] }, { gap: true });
  assert.equal(c.find('a1').approval, undefined);
});

test('a retried send (same key) that lands on the admission Hermes holds shows the approval it is waiting on', () => {
  const c = chat([...history]);
  c.attach({ pending: [], prompts: [{ kind: 'approval', prompt_id: 'p-9', execution_generation: 5, command: 'deploy', choices: ['once', 'deny'] }] }, { fresh: true });
  mine(c, 'a1', 'k12', 'deploy');
  c.on({ type: 'admitted', turnId: 'a1', receipt: { admission_id: 'adm-k12', status: 'started', execution_generation: 5 } });
  assert.equal(c.find('a1').approval.requestId, 'p-9');
  assert.equal(c.find('a1').approval.runId, 'adm-k12');
});

test('compaction moves the segment: the attach takes the new tip and, without a replay, reloads history', () => {
  const c = chat([...history]);
  c.attach({ session_id: 'root' }, { fresh: true });
  c.info(c.row('adm-c'));
  c.frame('message.start', {}, st('adm-c'));
  c.attach({ session_id: 'tip-2', pending: [c.row('adm-c')] }, { gap: true });
  assert.equal(c.state.sync.tip, 'tip-2');
  assert.ok(c.effects.some(e => e.type === 'loadHistory'));
  assert.equal(c.find('m-adm-c').status, 'streaming');
});

test('Stop and Steer target the turn\'s own generation: from its receipt, its row or its frames', () => {
  const c = chat([...history]);
  mine(c);
  c.on({ type: 'admitted', turnId: 'a1', receipt: { admission_id: 'adm-p', status: 'started', execution_generation: 5 } });
  c.info(c.row('adm-d', { execution_generation: 9 }));
  c.frame('message.start', {}, st('adm-e', 11));
  assert.equal(generationOf(c.state.sync, 'adm-p'), 5);
  assert.equal(generationOf(c.state.sync, 'adm-d'), 9);
  assert.equal(generationOf(c.state.sync, 'adm-e'), 11);
  assert.equal(generationOf(c.state.sync, 'adm-unknown'), undefined, 'unknown: the connection asks the receipt');
  assert.deepEqual(ownRunning(c.state), ['adm-p']);
});

test('a lost connection fails only the phone\'s own turns, as connection_lost (Retry reuses the key)', () => {
  const c = chat([...history]);
  mine(c);
  c.info(c.row('adm-d')); c.frame('message.start', {}, st('adm-d'));
  c.on({ type: 'status', status: 'reconnecting' });
  c.on({ type: 'lost', error: "Couldn't reach Hermes" });
  assert.deepEqual([c.find('a1').status, c.find('a1').errorCode], ['failed', 'connection_lost']);
  assert.equal(c.find('m-adm-d').status, 'streaming');
  assert.equal(c.state.busy, false);
});

test('a refusal ends every running reply and leaves one note', () => {
  const c = chat([...history]);
  mine(c);
  c.info(c.row('adm-d')); c.frame('message.start', {}, st('adm-d'));
  c.on({ type: 'refused', reason: 'not_bot_chat', message: 'gone' });
  assert.equal(c.find('a1').errorCode, 'not_bot_chat');
  assert.equal(c.find('m-adm-d').status, 'completed');
  assert.match(c.turns().at(-1).error, /Live updates stopped: gone/);
  assert.equal(c.turns().at(-1).local, true);
});

test('lagging history: a reload that doesn\'t have a just-finished reply yet keeps it, and the next one replaces it once', () => {
  const c = chat([...history]);
  c.info(c.row('adm-1', { text: 'first' }));
  c.frame('message.start', {}, st('adm-1'));
  c.frame('message.complete', { text: 'one', status: 'complete' }, st('adm-1'));
  mine(c, 'a2', 'k2', 'second');
  c.on({ type: 'admitted', turnId: 'a2', receipt: { admission_id: 'adm-2', status: 'started', execution_generation: 7 } });
  c.frame('message.complete', { text: 'two', status: 'complete' }, st('adm-2', 7));
  const lagging = [...history];
  c.on({ type: 'history', turns: lagging });
  assert.deepEqual(c.ids(), ['h1', 'h2', 'mu-adm-1', 'm-adm-1', 'u-a2', 'a2'], 'nothing the phone saw finish is dropped');
  const half = [...history, { id: 'h3', role: 'user', text: 'first' }, { id: 'h4', role: 'assistant', text: 'one', steps: [], status: 'completed' }];
  c.on({ type: 'history', turns: half });
  assert.deepEqual(c.ids(), ['h1', 'h2', 'mu-adm-1', 'm-adm-1', 'u-a2', 'a2']);
  assert.equal(c.find('m-adm-1').status, 'completed');
  const full = [...half, { id: 'h5', role: 'user', text: 'second' }, { id: 'h6', role: 'assistant', text: 'two', steps: [], status: 'completed' }];
  c.on({ type: 'history', turns: full });
  assert.deepEqual(c.ids(), ['h1', 'h2', 'mu-adm-1', 'm-adm-1', 'u-a2', 'a2']);
  assert.equal(c.turns().length, 6, 'each message once');
  c.on({ type: 'history', turns: full });
  assert.deepEqual(c.ids(), ['h1', 'h2', 'mu-adm-1', 'm-adm-1', 'u-a2', 'a2'], 'stable');
});

test('a finished reply stored with other text gives way once history answers its prompt', () => {
  const shown = [...history, { id: 'mu-adm-1', role: 'user', text: 'first', mirrorOf: 'adm-1' }, { id: 'm-adm-1', role: 'assistant', text: 'half', steps: [], status: 'completed', runId: 'adm-1', mirrored: true, prompt: 'first' }];
  const reloaded = [...history, { id: 'h3', role: 'user', text: 'first' }, { id: 'h4', role: 'assistant', text: 'whole reply', steps: [], status: 'completed' }];
  assert.deepEqual(mergeHistory(reloaded, shown).map(t => t.id), ['h1', 'h2', 'mu-adm-1', 'h4']);
  // An older, already shown "first" doesn't count: history must answer the prompt after what the chat had.
  const repeat = [...reloaded, { id: 'mu-adm-2', role: 'user', text: 'first', mirrorOf: 'adm-2' }, { id: 'm-adm-2', role: 'assistant', text: 'again', steps: [], status: 'completed', runId: 'adm-2', mirrored: true, prompt: 'first' }];
  assert.deepEqual(mergeHistory(reloaded, repeat).map(t => t.id), ['h1', 'h2', 'h3', 'h4', 'mu-adm-2', 'm-adm-2']);
});

test('a history reload keeps phone-only notes, failed and cancelled replies, and a failed unstored turn\'s own message', () => {
  const local = { id: 'a-local', role: 'assistant', text: 'model: x', steps: [], status: 'completed', local: true };
  const failed = { id: 'm-adm-f', role: 'assistant', text: '', steps: [], status: 'failed', error: 'boom', runId: 'adm-f', mirrored: true };
  const shown = [...history, { id: 'mu-adm-f', role: 'user', text: 'try', mirrorOf: 'adm-f' }, failed, local];
  assert.deepEqual(mergeHistory([...history, { id: 'h3', role: 'user', text: 'try' }], shown).map(x => x.id), ['h1', 'h2', 'mu-adm-f', 'm-adm-f', 'a-local']);
  const mineU = { id: 'u9', role: 'user', text: 'look', imageCount: 1 };
  const mineA = { id: 'a9', role: 'assistant', text: '', steps: [], status: 'failed', errorCode: 'attachments_unsupported', prompt: 'look' };
  assert.deepEqual(mergeHistory(history, [...history, mineU, mineA]).map(x => x.id), ['h1', 'h2', 'u9', 'a9']);
  // Shown before a stored turn: it goes back before it.
  const note = { id: 'n1', role: 'assistant', text: 'cmd', steps: [], status: 'completed', local: true };
  assert.deepEqual(mergeHistory(history, [history[0], note, history[1]]).map(x => x.id), ['h1', 'n1', 'h2']);
});

test('the label names the surface the way the CLI does', () => {
  assert.equal(mirrorLabel({ kind: 'desktop' }), 'Desktop');
  assert.equal(mirrorLabel({ kind: 'webapp' }), 'Webapp');
  assert.equal(mirrorLabel({ kind: 'tui', name: 'hermes' }), 'TUI');
  assert.equal(mirrorLabel({ name: 'hermes-cli' }), 'hermes-cli');
  assert.equal(mirrorLabel(null), 'another device');
});

test('history rows keep their transcript id, scoped to their chat, so a reload maps each message to the same turn', async () => {
  execSync('./node_modules/.bin/esbuild src/history-turns.ts --bundle --format=esm --platform=node --outfile=node_modules/.cache/poc-shared-chat/history-turns.mjs --log-level=error');
  const { loadTurns } = await import('../node_modules/.cache/poc-shared-chat/history-turns.mjs');
  const raw = { messages: [{ id: 41, role: 'user', content: 'same', timestamp: 1 }, { id: 42, role: 'assistant', content: 'same', timestamp: 2 }] };
  assert.deepEqual(loadTurns(raw).turns.map(t => t.id), ['h41', 'h42']);
  assert.deepEqual(loadTurns(raw).turns.map(t => t.id), loadTurns(raw).turns.map(t => t.id));
  const a = loadTurns(raw, [], 'bot-a').turns[0].id, b = loadTurns(raw, [], 'bot-b').turns[0].id;
  assert.notEqual(a, b, 'the same row id in two profiles never collides (reactions key on it)');
  assert.equal(a, loadTurns(raw, [], 'bot-a').turns[0].id, 'still stable across reloads');
  // A named row never borrows a shown turn's id by its text (an old "same" is not the phone's new "same").
  const shown = [{ id: 'u-new', role: 'user', text: 'same' }];
  assert.deepEqual(loadTurns({ messages: [raw.messages[0]] }, shown, 'bot-a').turns.map(t => t.id), ['hbot-a:41']);
  assert.deepEqual(loadTurns({ messages: [{ role: 'user', content: 'same' }] }, shown).turns.map(t => t.id), ['u-new'], 'an unnamed row still does');
});

test("a reply's stream never spills into another run's reply opened after it, and a mirrored reply's segments stay mirrored", async () => {
  execSync('./node_modules/.bin/esbuild src/chat-model.ts --bundle --format=esm --platform=node --outfile=node_modules/.cache/poc-shared-chat/chat-model.mjs --log-level=error');
  const { applyStream } = await import('../node_modules/.cache/poc-shared-chat/chat-model.mjs');
  let n = 0; const fresh = () => `y${n++}`;
  const phone = { id: 'a1', role: 'assistant', text: 'mine', steps: [], status: 'streaming', runId: 'adm-p' };
  const mirrored = { id: 'm-adm-x', role: 'assistant', text: '', steps: [], status: 'streaming', runId: 'adm-x', mirrored: true };
  const out = applyStream([phone, mirrored], 'a1', [{ type: 'delta', text: '!' }, { type: 'done', status: 'completed' }], fresh);
  assert.deepEqual(out.map(t => [t.text, t.status]), [['mine!', 'completed'], ['', 'streaming']]);
  const split = applyStream([{ ...mirrored, text: 'note' }], 'm-adm-x', [{ type: 'tool', phase: 'started', tool: 't' }], fresh);
  assert.deepEqual(split.map(t => t.mirrored), [true, true]);
});

test('a turn that ended only on the phone (lost connection, refusal) comes back to life when an attach finds it still running', () => {
  const ring = (adm, gen) => [{ type: 'message.start', session_id: 'S', payload: {}, seq: 1, ...st(adm, gen) }, { type: 'message.delta', session_id: 'S', payload: { text: 'so far' }, seq: 2, ...st(adm, gen) }];
  // The phone's own turn: lost, the chat closed and reopened while Hermes still runs it.
  const c = chat([...history]);
  mine(c);
  c.on({ type: 'admitted', turnId: 'a1', receipt: { admission_id: 'adm-p', status: 'started', execution_generation: 5 } });
  c.on({ type: 'lost', error: 'gone' });
  assert.equal(c.find('a1').errorCode, 'connection_lost');
  c.attach({ last_sequence: 2, pending: [c.row('adm-p', { input_id: 'k1', execution_generation: 5 })] }, { fresh: true, backfill: ring('adm-p', 5) });
  assert.deepEqual([c.find('a1').status, c.find('a1').text, c.find('a1').errorCode], ['streaming', 'so far', undefined]);
  assert.equal(c.state.busy, true);
  c.frame('message.complete', { text: 'all done', status: 'complete' }, st('adm-p', 5));
  assert.deepEqual([c.find('a1').status, c.find('a1').text], ['completed', 'all done']);
  assert.equal(c.state.busy, false);
  // Another surface's reply ended by a refusal, then the chat reopened while it still runs.
  const d = chat([...history]);
  d.info(d.row('adm-d')); d.frame('message.start', {}, st('adm-d'));
  d.on({ type: 'refused', reason: 'not_bot_chat', message: 'gone' });
  d.attach({ last_sequence: 2, pending: [d.row('adm-d')] }, { fresh: true, backfill: ring('adm-d', 6) });
  assert.equal(d.find('m-adm-d').status, 'streaming');
  d.frame('message.complete', { text: 'fine', status: 'complete' }, st('adm-d'));
  assert.deepEqual([d.find('m-adm-d').status, d.find('m-adm-d').text], ['completed', 'fine']);
});

test('a send lost before its receipt is still the phone\'s own when its row and frames turn up: never mirrored, it resumes', () => {
  const c = chat([...history]);
  mine(c);
  c.on({ type: 'lost', error: 'gone' });
  assert.equal(c.find('a1').errorCode, 'connection_lost');
  c.info(c.row('adm-p', { input_id: 'k1', client: { kind: 'mobile' }, text: 'mine', execution_generation: 5 }));
  c.frame('message.start', {}, st('adm-p', 5));
  c.frame('message.delta', { text: 'back' }, st('adm-p', 5));
  assert.ok(!c.turns().some(t => t.mirrored || t.mirrorOf), 'no "Continued on Mobile" copy');
  assert.deepEqual([c.find('a1').runId, c.find('a1').status, c.find('a1').text], ['adm-p', 'streaming', 'back']);
});

test('a prompt-less reply (automation) and its sealed notes give way once history has a stored reply after them', () => {
  const c = chat([...history]);
  c.info(c.row('adm-a', { automation: true }));
  c.frame('message.start', {}, st('adm-a'));
  c.frame('message.interim', { text: 'checking' }, st('adm-a'));
  c.frame('message.complete', { text: 'cron result', status: 'complete' }, st('adm-a'));
  assert.ok(c.turns().filter(t => t.runId === 'adm-a').length >= 2);
  c.on({ type: 'history', turns: [...history] });
  assert.ok(c.turns().some(t => t.runId === 'adm-a'), 'kept while history lags');
  c.on({ type: 'history', turns: [...history, { id: 'h3', role: 'assistant', text: 'cron result (stored)', steps: [], status: 'completed' }] });
  assert.deepEqual(c.ids(), ['h1', 'h2', 'h3']);
});

test('a turn history stores keeps the id the chat showed it under, so its reaction stays', () => {
  const c = chat([...history]);
  mine(c, 'a1', 'k1', 'hello');
  c.on({ type: 'admitted', turnId: 'a1', receipt: { admission_id: 'adm-p', status: 'started', execution_generation: 5 } });
  c.frame('message.complete', { text: 'hi there', status: 'complete' }, st('adm-p', 5));
  const stored = [...history, { id: 'h3', role: 'user', text: 'hello' }, { id: 'h4', role: 'assistant', text: 'hi there', steps: [], status: 'completed' }];
  c.on({ type: 'history', turns: stored });
  assert.deepEqual(c.ids(), ['h1', 'h2', 'u-a1', 'a1']);
  assert.equal(c.find('a1').status, 'completed');
  c.on({ type: 'history', turns: stored });
  assert.deepEqual(c.ids(), ['h1', 'h2', 'u-a1', 'a1'], 'stable across reloads');
});

test('a turn Hermes itself ended stays ended, even if an attach\'s pending rows still list it for a moment', () => {
  const c = chat([...history]);
  c.info(c.row('adm-d')); c.frame('message.start', {}, st('adm-d'));
  c.frame('message.complete', { text: 'done', status: 'complete' }, st('adm-d'));
  c.attach({ pending: [c.row('adm-d')] }, { gap: true });
  assert.equal(c.find('m-adm-d').status, 'completed');
  assert.equal(c.find('m-adm-d').text, 'done');
});

test('a send the connection gives up on as connection_lost (Hermes restarting) stays provisional, even when its key already names an admission', () => {
  const c = chat([...history]);
  // A same-key Retry whose admission Hermes still lists: the send links to it at once.
  c.info(c.row('adm-p', { input_id: 'k1', client: { name: 'hermione-android', kind: 'mobile' }, text: 'mine', execution_generation: 5 }));
  mine(c);
  assert.equal(c.find('a1').runId, 'adm-p');
  c.on({ type: 'submitFailed', turnId: 'a1', code: 'connection_lost', error: 'Hermes is restarting' });
  assert.deepEqual([c.find('a1').status, c.find('a1').errorCode], ['failed', 'connection_lost']);
  assert.deepEqual(ownUnsettled(c.state), ['adm-p'], 'the next attach still asks its receipt');
  c.frame('message.delta', { text: 'still going' }, st('adm-p', 5));
  assert.deepEqual([c.find('a1').status, c.find('a1').text], ['streaming', 'still going'], 'a frame of it revives it');
});

test('a turn given up as connection_lost that Hermes finished unseen ends from its receipt, or gives way to history', () => {
  const c = chat([...history]);
  mine(c, 'a1', 'k1', 'long task');
  c.on({ type: 'admitted', turnId: 'a1', receipt: { admission_id: 'adm-p', status: 'started', execution_generation: 5 } });
  c.on({ type: 'lost', error: 'gone' });
  assert.deepEqual(ownRunning(c.state), [], 'not running');
  assert.deepEqual(ownUnsettled(c.state), ['adm-p'], 'but its receipt is still asked');
  c.on({ type: 'receipt', admissionId: 'adm-p', receipt: { status: 'terminal', outcome: 'completed', result: { final_response: 'finished while away' } } });
  assert.deepEqual([c.find('a1').status, c.find('a1').text, c.find('a1').errorCode], ['completed', 'finished while away', undefined]);
  assert.deepEqual(ownUnsettled(c.state), []);
  // Without a receipt (a send lost before its receipt): history answering its prompt replaces it.
  const d = chat([...history]);
  mine(d, 'a2', 'k2', 'other task');
  d.on({ type: 'lost', error: 'gone' });
  d.on({ type: 'history', turns: [...history, { id: 'h3', role: 'user', text: 'other task' }, { id: 'h4', role: 'assistant', text: 'stored answer', steps: [], status: 'completed' }] });
  assert.deepEqual(d.ids(), ['h1', 'h2', 'u-a2', 'h4']);
  assert.ok(!d.turns().some(t => t.status === 'failed'));
});

test('an outcome the connection gave up asking about (Hermes restarting) fails only that turn, provisionally; its receipt settles it later', () => {
  const c = chat([...history]);
  mine(c, 'a1', 'k1', 'first');
  c.on({ type: 'admitted', turnId: 'a1', receipt: { admission_id: 'adm-1', status: 'started', execution_generation: 5 } });
  mine(c, 'a2', 'k2', 'second');
  c.on({ type: 'admitted', turnId: 'a2', receipt: { admission_id: 'adm-2', status: 'queued' } });
  c.on({ type: 'lost', admissionId: 'adm-1', error: 'Hermes is restarting (runtime_draining) and hasn\'t said how this turn ended yet.' });
  assert.deepEqual([c.find('a1').status, c.find('a1').errorCode], ['failed', 'connection_lost'], 'Retry reuses its key');
  assert.equal(c.find('a2').status, 'streaming', 'another turn is not touched');
  assert.ok(!c.state.sync.ended.includes('adm-1'), 'provisional: Hermes did not end it');
  assert.deepEqual(ownUnsettled(c.state).sort(), ['adm-1', 'adm-2'], 'its outcome is still asked');
  c.on({ type: 'receipt', admissionId: 'adm-1', receipt: { status: 'terminal', outcome: 'completed', result: { final_response: 'done' } } });
  assert.deepEqual([c.find('a1').status, c.find('a1').text, c.find('a1').errorCode], ['completed', 'done', undefined]);
});

test('a turn whose admission is read after its connection dropped shows reconnecting until the connection is live again', () => {
  const c = chat([...history]);
  mine(c);
  c.attach({}, { fresh: true });
  c.on({ type: 'status', status: 'live' });
  c.on({ type: 'status', status: 'reconnecting' });
  c.on({ type: 'admitted', turnId: 'a1', receipt: { admission_id: 'adm-p', status: 'started', execution_generation: 5 } });
  assert.equal(c.find('a1').reconnecting, true, 'the answer came in just before the drop');
  c.on({ type: 'status', status: 'live' });
  assert.equal(c.find('a1').reconnecting, false);
});

test('a turn its receipt ends with no stored result (nothing to show) reads its reply from history', () => {
  const c = chat([...history]);
  mine(c, 'a1', 'k1', 'task');
  c.on({ type: 'admitted', turnId: 'a1', receipt: { admission_id: 'adm-p', status: 'started', execution_generation: 5 } });
  c.on({ type: 'receipt', admissionId: 'adm-p', receipt: { admission_id: 'adm-p', status: 'terminal', outcome: 'completed' } });
  assert.equal(c.find('a1').status, 'completed');
  assert.deepEqual(c.effects.filter(e => e.type === 'loadHistory').length, 1);
  c.on({ type: 'history', turns: [...history, { id: 'h3', role: 'user', text: 'task' }, { id: 'h4', role: 'assistant', text: 'stored reply', steps: [], status: 'completed' }] });
  assert.deepEqual(c.ids(), ['h1', 'h2', 'u-a1', 'h4'], 'the empty reply gives way to the stored one');
  // A receipt with its result needs no history.
  const d = chat([...history]);
  mine(d, 'a2', 'k2', 'task');
  d.on({ type: 'admitted', turnId: 'a2', receipt: { admission_id: 'adm-q', status: 'started', execution_generation: 5 } });
  d.on({ type: 'receipt', admissionId: 'adm-q', receipt: { admission_id: 'adm-q', status: 'terminal', outcome: 'completed', result: { final_response: 'here' } } });
  assert.equal(d.find('a2').text, 'here');
  assert.ok(!d.effects.some(e => e.type === 'loadHistory'));
});

test('a Retry under a new key drops the old key: the first run, still going, never lands in the retried turn', () => {
  const c = chat([...history]);
  mine(c, 'a1', 'k1', 'deploy');
  c.on({ type: 'admitted', turnId: 'a1', receipt: { admission_id: 'adm-1', status: 'started', execution_generation: 5 } });
  c.on({ type: 'refused', reason: 'not_bot_chat', message: 'gone' }); // ended on the phone only
  // Retry: only a lost connection reuses the key, so the turn starts over under a new one.
  c.state = { ...c.state, turns: c.state.turns.map(t => t.id === 'a1' ? { id: 'a1', role: 'assistant', text: '', steps: [], status: 'streaming', prompt: 'deploy', key: 'k2' } : t) };
  c.on({ type: 'submit', turnId: 'a1', key: 'k2' });
  // The new connection attaches while Hermes still runs the first submission.
  const ring = [{ type: 'message.start', session_id: 'S', payload: {}, seq: 1, ...st('adm-1', 5) }, { type: 'message.delta', session_id: 'S', payload: { text: 'first run' }, seq: 2, ...st('adm-1', 5) }];
  c.attach({ last_sequence: 2, pending: [c.row('adm-1', { input_id: 'k1', execution_generation: 5, client: { kind: 'mobile' } })] }, { fresh: true, backfill: ring });
  assert.deepEqual([c.find('a1').runId, c.find('a1').text], [undefined, ''], 'the retried turn waits for its own admission');
  c.on({ type: 'admitted', turnId: 'a1', receipt: { admission_id: 'adm-2', status: 'started', execution_generation: 7 } });
  c.frame('message.delta', { text: 'second run' }, st('adm-2', 7));
  c.frame('message.delta', { text: ', more' }, st('adm-1', 5));
  assert.deepEqual(c.turns().filter(t => t.runId === 'adm-2').map(t => [t.id, t.text]), [['a1', 'second run']], 'only its own run');
  assert.equal(c.find('m-adm-1')?.text, 'first run, more', 'the first run shows apart, as the session has it');
});

test('a Retry under a new key of a reply\'s last segment: the first run, still going, stays in its own segments', () => {
  const c = chat([...history]);
  mine(c, 'a1', 'k1', 'deploy');
  c.on({ type: 'admitted', turnId: 'a1', receipt: { admission_id: 'adm-1', status: 'started', execution_generation: 5 } });
  c.frame('message.delta', { text: 'checking' }, st('adm-1', 5));
  c.frame('tool.start', { name: 'terminal' }, st('adm-1', 5)); // seals 'checking' as a note; the reply goes on in a new segment
  c.on({ type: 'refused', reason: 'not_bot_chat', message: 'gone' });
  const last = c.turns().filter(t => t.runId === 'adm-1').at(-1).id;
  assert.notEqual(last, 'a1');
  // Retry acts on the failed (last) segment: it starts over under a new key; the note before it stays.
  c.state = { ...c.state, turns: c.state.turns.map(t => t.id === last ? { id: last, role: 'assistant', text: '', steps: [], status: 'streaming', prompt: 'deploy', key: 'k2' } : t) };
  c.on({ type: 'submit', turnId: last, key: 'k2' });
  const ev = (seq, type, payload) => ({ type, session_id: 'S', payload, seq, ...st('adm-1', 5) });
  const ring = [ev(1, 'message.start', {}), ev(2, 'message.delta', { text: 'checking' }), ev(3, 'tool.start', { name: 'terminal' }), ev(4, 'message.delta', { text: 'first run' })];
  c.attach({ last_sequence: 4, pending: [c.row('adm-1', { input_id: 'k1', execution_generation: 5, client: { kind: 'mobile' } })] }, { fresh: true, backfill: ring });
  assert.deepEqual([c.find(last).runId, c.find(last).text, c.find(last).status], [undefined, '', 'streaming'], 'the retried segment waits for its own admission');
  c.on({ type: 'admitted', turnId: last, receipt: { admission_id: 'adm-2', status: 'started', execution_generation: 7 } });
  c.frame('message.delta', { text: 'second run' }, st('adm-2', 7));
  c.frame('message.delta', { text: ', more' }, st('adm-1', 5));
  assert.deepEqual(c.turns().filter(t => t.runId === 'adm-2').map(t => [t.id, t.text]), [[last, 'second run']], 'only its own run');
  assert.deepEqual(c.turns().filter(t => t.runId === 'adm-1').map(t => t.text), ['checking', 'first run, more'], 'the first run stays in its own segments');
});

test('each outcome Hermes ends an admission with shows as what it is, from a receipt or a completion that names only the outcome', () => {
  // persistence/authority/admissions.py AdmissionOutcome (a receipt reports `steering` as started).
  const cases = { completed: 'completed', interrupted: 'cancelled', cancelled: 'cancelled', failed: 'failed', rejected: 'failed', steered: 'completed', 'not-known-yet': 'unknown' };
  for (const [outcome, status] of Object.entries(cases)) {
    // The receipt (an attach after a drop, or a resubmitted key).
    const c = chat([...history]);
    mine(c, 'a1', 'k1', 'task');
    c.on({ type: 'admitted', turnId: 'a1', receipt: { admission_id: 'adm-p', status: 'queued' } });
    c.on({ type: 'receipt', admissionId: 'adm-p', receipt: { admission_id: 'adm-p', status: 'terminal', outcome, ...(outcome === 'completed' ? { result: { final_response: 'done' } } : {}) } });
    assert.equal(c.find('a1').status, status, `receipt: ${outcome}`);
    // The completion Hermes publishes for a queued admission it cancels or steers names only the outcome.
    const d = chat([...history]);
    mine(d, 'a1', 'k1', 'task');
    d.on({ type: 'admitted', turnId: 'a1', receipt: { admission_id: 'adm-p', status: 'queued' } });
    d.frame('message.complete', { text: '', content: '', admission_id: 'adm-p', outcome }, { admission_id: 'adm-p' });
    assert.equal(d.find('a1').status, status, `completion: ${outcome}`);
    if (outcome === 'rejected') assert.match(c.find('a1').error, /rejected/);
    if (outcome === 'steered') assert.match(d.find('a1').text, /added to the reply that was already running/i, 'not an empty reply');
    if (status === 'unknown') assert.equal(c.find('a1').errorCode, 'unknown_execution', 'never retried blindly');
  }
});

test('a reply whose end comes from a receipt after a history reload already stored it shows once', () => {
  const c = chat([...history]);
  mine(c, 'a1', 'k1', 'long task');
  c.on({ type: 'lost', error: 'gone' });
  // Retry (same key) of a turn Hermes finished meanwhile; the re-attach can't replay, so history is read too.
  c.state = { ...c.state, turns: c.state.turns.map(t => t.id === 'a1' ? { id: 'a1', role: 'assistant', text: '', steps: [], status: 'streaming', prompt: 'long task', key: 'k1' } : t) };
  c.on({ type: 'submit', turnId: 'a1', key: 'k1' });
  c.attach({}, { gap: true });
  c.on({ type: 'admitted', turnId: 'a1', receipt: { admission_id: 'adm-p', status: 'terminal', outcome: 'completed' } });
  const stored = [...history, { id: 'h3', role: 'user', text: 'long task' }, { id: 'h4', role: 'assistant', text: 'finished while away', steps: [], status: 'completed' }];
  c.on({ type: 'history', turns: stored }); // lands before the receipt
  const before = c.effects.length;
  c.on({ type: 'receipt', admissionId: 'adm-p', receipt: { admission_id: 'adm-p', status: 'terminal', outcome: 'completed', result: { final_response: 'finished while away' } } });
  assert.deepEqual(c.ids(), ['h1', 'h2', 'u-a1', 'h4'], 'once, in its stored form');
  assert.equal(c.state.busy, false);
  assert.deepEqual(c.effects.slice(before).map(e => [e.type, e.turnId, e.status, e.text]), [['done', 'a1', 'completed', 'finished while away']], 'it still ends (preview, notification)');
  c.on({ type: 'history', turns: stored });
  assert.deepEqual(c.ids(), ['h1', 'h2', 'u-a1', 'h4'], 'stable');
});
