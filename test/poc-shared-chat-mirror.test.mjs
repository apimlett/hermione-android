// Live mirroring of the shared Bot Chat: while the chat is open, turns another surface (Desktop, the
// Webapp, the CLI) sends into the same session appear on the phone as they run, on the same connection
// the phone sends on. Recognition follows the gateway's own multi-surface mechanism: the pending admission
// rows the owner publishes in session.info (gateway/session_authority.py _publish_pending) name each turn's
// input_id and client, and the CLI paints a turn as another surface's when its row is not one of its own
// submissions (hermes_cli/gateway_tools_notify.py viewer_turn_event). Fake sockets: client behaviour only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gateway, open, pause, receipt, stamp, BOT, DESKTOP } from './bot-chat-harness.mjs';

test('a turn sent from Desktop appears live: labelled prompt, streaming text, tool progress, completion', async () => {
  const g = gateway();
  const c = open(g);
  await pause();
  assert.deepEqual(g.sockets[0].protocols, ['hermes-gateway-v1']);
  assert.deepEqual(g.sent.find(f => f.method === 'client.capabilities').params, { client: { name: 'hermione-android', kind: 'mobile' } });
  g.foreignTurn('adm-d1', 'deploy the site', { frames: ['start', 'delta:Desk', 'tool', 'delta:top'] });
  await pause();
  assert.deepEqual(c.turn('mu-adm-d1'), { id: 'mu-adm-d1', role: 'user', text: 'deploy the site', at: c.turn('mu-adm-d1').at, via: 'Desktop', mirrorOf: 'adm-d1' });
  assert.equal(c.text('adm-d1'), 'Desktop');
  assert.equal(c.reply('adm-d1').flatMap(t => t.steps).length, 1);
  g.frame('complete:Desktop', { admission_id: 'adm-d1', execution_generation: 6 });
  await pause();
  assert.ok(c.reply('adm-d1').every(t => t.status === 'completed'));
  assert.equal(c.state.busy, false);
  c.conn.close();
});

test('one connection sends the phone\'s turn and mirrors Desktop\'s at the same time', async () => {
  const g = gateway({ answer: (method, params, s) => {
    if (method !== 'prompt.submit') return undefined;
    s.after = () => { g.publish('message.start', {}, stamp('k1')); g.foreignTurn('adm-d', 'from desktop', { frames: ['start', 'delta:D'] }); g.publish('message.delta', { text: 'P' }, stamp('k1')); };
    return receipt('k1');
  } });
  const c = open(g);
  await pause();
  c.send('from phone', 'k1');
  await pause(30);
  assert.equal(g.sockets.length, 1, 'one socket for both');
  assert.equal(c.text('adm-k1'), 'P');
  assert.equal(c.text('adm-d'), 'D');
  assert.deepEqual(c.turns().map(t => t.id), ['u-k1', 'a-k1', 'mu-adm-d', 'm-adm-d']);
  c.conn.close();
});

test('approvals of a Desktop turn reach the phone and are answered on the same connection', async () => {
  const g = gateway();
  const c = open(g);
  await pause();
  g.foreignTurn('adm-d2', 'clean up', { frames: ['start', 'approval:p-9'] });
  await pause();
  const approval = c.turn('m-adm-d2').approval;
  assert.deepEqual([approval.runId, approval.requestId, approval.generation, approval.detail], ['adm-d2', 'p-9', 6, 'make deploy']);
  await c.conn.approve('adm-d2', 'p-9', 6, 'once');
  const respond = g.sent.find(f => f.method === 'approval.respond');
  assert.equal(respond.socket, 0, 'answered on the chat\'s connection, no extra one');
  assert.deepEqual(respond.params, { session_id: BOT, execution_generation: 6, prompt_id: 'p-9', choice: 'once' });
  g.publish('approval.settled', { prompt_id: 'p-9', execution_generation: 6 }, { admission_id: 'adm-d2', execution_generation: 6 });
  await pause();
  assert.equal(c.turn('m-adm-d2').approval, undefined);
  assert.equal(g.sockets.length, 1);
  c.conn.close();
});

test("the phone's own turns are never mirrored, even when its pending row arrives before the submit returns", async () => {
  const g = gateway({ answer: (method, params, s) => {
    if (method !== 'prompt.submit') return undefined;
    // The row and the first frames beat the receipt.
    g.publish('session.info', { pending: [g.row('adm-phone', 'from the phone', { input: params.submission_id, client: { name: 'hermione-android', kind: 'mobile' }, gen: 5 })] });
    g.publish('message.start', {}, { admission_id: 'adm-phone', execution_generation: 5 });
    g.publish('message.delta', { text: 'mine' }, { admission_id: 'adm-phone', execution_generation: 5 });
    return receipt('x', { admission_id: 'adm-phone' });
  } });
  const c = open(g);
  await pause();
  c.send('from the phone', 'phone-key-1');
  await pause(30);
  assert.ok(!c.turns().some(t => t.mirrored || t.mirrorOf));
  assert.equal(c.text('adm-phone'), 'mine');
  c.conn.close();
});

test('a frame that arrives before its pending row is held until the row says whose turn it is', async () => {
  const g = gateway();
  const c = open(g);
  await pause();
  const st = { admission_id: 'adm-late', execution_generation: 8 };
  g.frame('start', st); g.frame('delta:Hi', st);
  await pause();
  assert.deepEqual(c.turns(), []);
  g.publish('session.info', { pending: [{ admission_id: 'adm-late', input_id: 'tui-1', text: 'late row', status: 'started', client: { name: 'hermes', kind: 'tui' } }] });
  await pause();
  assert.equal(c.turn('mu-adm-late').via, 'TUI');
  assert.equal(c.text('adm-late'), 'Hi');
  c.conn.close();
});

test('automation and hidden turns show the reply without inventing a user message', async () => {
  const g = gateway();
  const c = open(g);
  await pause();
  g.foreignTurn('adm-auto', '[IMPORTANT: Background process finished]', { row: { automation: true } });
  g.foreignTurn('adm-hidden', 'model-only text', { row: { display_kind: 'hidden' } });
  await pause();
  assert.deepEqual(c.turns().map(t => t.id).filter(id => !id.startsWith('x')), ['m-adm-auto', 'm-adm-hidden']);
  c.conn.close();
});

test('attaching while a Desktop turn is in flight shows its progress so far, open prompts, and the rest live', async () => {
  const st = { admission_id: 'adm-run', execution_generation: 6 };
  const ring = [
    { type: 'message.start', session_id: BOT, payload: {}, replay_epoch: 'e1', seq: 1, ...st },
    { type: 'message.delta', session_id: BOT, payload: { text: 'Work' }, replay_epoch: 'e1', seq: 2, ...st },
    { type: 'approval.request', session_id: BOT, payload: { kind: 'approval', prompt_id: 'p-1', execution_generation: 6, command: 'x', choices: ['once', 'deny'] }, replay_epoch: 'e1', seq: 3, ...st },
  ];
  const g = gateway({ ring, snapshot: { running: true, execution_generation: 6,
    pending: [{ admission_id: 'adm-run', input_id: 'desk-x', text: 'long job', status: 'started', execution_generation: 6, client: DESKTOP }],
    prompts: [{ kind: 'approval', prompt_id: 'p-1', execution_generation: 6, command: 'x', choices: ['once', 'deny'] }] } });
  const c = open(g);
  await pause();
  assert.equal(c.turn('mu-adm-run').text, 'long job');
  assert.deepEqual(g.sent.find(f => f.method === 'session.events.since').params, { session_id: BOT, last_sequence: 0, replay_epoch: 'e1' });
  assert.equal(c.approvals().length, 1, 'the open prompt is shown once (ring and snapshot agree)');
  g.frame('delta:ing', st); g.frame('complete:Working', st);
  await pause();
  assert.equal(c.text('adm-run'), 'Working');
  assert.equal(c.turn('m-adm-run').status, 'completed');
  c.conn.close();
});

test('reopening the chat mid-turn rebuilds the shown reply from the replay ring instead of doubling it', async () => {
  const st = { admission_id: 'adm-run', execution_generation: 6 };
  const ring = [
    { type: 'message.start', session_id: BOT, payload: {}, replay_epoch: 'e1', seq: 1, ...st },
    { type: 'message.delta', session_id: BOT, payload: { text: 'Hello ' }, replay_epoch: 'e1', seq: 2, ...st },
    { type: 'message.delta', session_id: BOT, payload: { text: 'wor' }, replay_epoch: 'e1', seq: 3, ...st },
  ];
  const g = gateway({ ring, snapshot: { running: true, execution_generation: 6,
    pending: [{ admission_id: 'adm-run', input_id: 'desk-y', text: 'job', status: 'started', execution_generation: 6, client: DESKTOP }] } });
  const c = open(g);
  await pause();
  assert.equal(c.text('adm-run'), 'Hello wor');
  c.conn.close(); // the chat is closed; it keeps what it showed
  const again = open(g);
  again.state = c.state;
  await pause();
  assert.equal(again.text('adm-run'), 'Hello wor');
  assert.deepEqual(again.turns().map(t => t.id), ['mu-adm-run', 'm-adm-run']);
  again.conn.close();
});

test('a transient JSON-RPC error (internal error) on re-attach is retried, not treated as a refusal', async () => {
  let fails = 1;
  const g = gateway({ refuse: (method) => method === 'session.resume' && fails-- > 0 ? { code: -32603, message: 'Internal error' } : null });
  const c = open(g);
  await pause(60);
  assert.ok(!c.events.some(e => e.type === 'refused'), 'not a refusal');
  assert.ok(g.sockets.length >= 2, 'reconnected');
  assert.equal(g.sockets.at(-1).attached, true);
  c.conn.close();
});

test('a dropped connection reconnects and replays what was missed exactly once', async () => {
  const g = gateway();
  const c = open(g);
  await pause();
  const st = { admission_id: 'adm-net', execution_generation: 6 };
  g.foreignTurn('adm-net', 'q', { frames: ['start', 'delta:A'] });
  await pause();
  g.sockets[0].drop();
  g.frame('delta:B', st); // published while the phone was away
  await pause(40);
  assert.equal(g.sockets.length, 2);
  const since = g.sent.filter(f => f.method === 'session.events.since').at(-1);
  assert.equal(since.socket, 1);
  assert.equal(since.params.last_sequence, 3);
  assert.ok(g.methods(1).indexOf('session.events.since') < g.methods(1).indexOf('session.resume'), 'replay first, then re-attach');
  g.frame('delta:C', st); g.frame('complete:ABC', st);
  await pause();
  assert.equal(c.text('adm-net'), 'ABC');
  assert.equal(c.turns().filter(t => t.id === 'mu-adm-net').length, 1);
  assert.equal(c.effects.filter(e => e.type === 'loadHistory').length, 1, 'only the first attach reads history; a replayed gap needs none');
  c.conn.close();
});

test('a live frame that beats the replay on reconnect does not hide the replayed frames', async () => {
  let g;
  g = gateway({ since: (params, ring, s) => {
    const d = g.publish('message.delta', { text: 'D' }, { admission_id: 'adm-race', execution_generation: 6 });
    s.deliver({ jsonrpc: '2.0', method: 'event', params: d });
    return { events: ring.filter(e => e.seq > params.last_sequence && e !== d), snapshot_required: false, replay_epoch: 'e1', latest_seq: d.seq };
  } });
  const c = open(g);
  await pause();
  const st = { admission_id: 'adm-race', execution_generation: 6 };
  g.foreignTurn('adm-race', 'q', { frames: ['start', 'delta:A'] });
  await pause();
  g.sockets[0].drop();
  g.frame('delta:B', st); g.frame('delta:C', st);
  await pause(40);
  assert.equal(c.text('adm-race'), 'ABCD');
  c.conn.close();
});

test('after a compaction the connection re-attaches by the root id, not the stale segment, and reloads history', async () => {
  const ROOT = 'local-root';
  let g;
  g = gateway({ refuse: (method, params, s) => g.sockets.indexOf(s) >= 1 && params.session_id === BOT ? 'not_bot_chat' : null });
  let resolved = 0;
  const c = open(g, { root: ROOT, resolve: async () => { resolved++; return ROOT; } });
  await pause();
  assert.deepEqual(g.sent.find(f => f.method === 'session.resume').params, { session_id: ROOT, omit_messages: true });
  g.state.snapshot = { ...g.state.snapshot, session_id: 'local-tip-2', stored_session_id: 'local-tip-2' }; // compaction
  g.sockets[0].drop();
  await pause(40);
  assert.equal(g.sockets.length, 2, 'one reconnect, no retry loop');
  assert.deepEqual(g.sent.filter(f => f.socket === 1 && f.method === 'session.resume').map(f => f.params.session_id), [ROOT]);
  assert.ok(c.effects.some(e => e.type === 'loadHistory'));
  assert.equal(c.state.sync.tip, 'local-tip-2');
  assert.equal(resolved, 0, 'the root still resolves: no lookup needed');
  c.conn.close();
});

test('a Bot Chat replaced on the server is looked up again; one still refused stops the connection with a reason', async () => {
  const NEW = 'local-botchat-new';
  let g;
  g = gateway({ refuse: (method, params, s) => g.sockets.indexOf(s) >= 1 && params.session_id === BOT ? 'not_bot_chat' : null });
  let resolved = 0;
  const c = open(g, { resolve: async () => { resolved++; return NEW; } });
  await pause();
  g.sockets[0].drop();
  await pause(40);
  assert.equal(resolved, 1);
  assert.equal(g.sockets.length, 2);
  assert.deepEqual(g.sent.filter(f => f.socket === 1 && f.method === 'session.resume').map(f => f.params.session_id), [BOT, NEW]);
  assert.ok(c.effects.some(e => e.type === 'loadHistory'));
  c.conn.close();

  // The lookup names the same chat the relay refuses: permanent. Say so once, never retry.
  const g2 = gateway({ refuse: (method) => method === 'session.resume' ? 'not_bot_chat' : null });
  let resolved2 = 0;
  const c2 = open(g2, { resolve: async () => { resolved2++; return BOT; } });
  await pause(60);
  assert.equal(resolved2, 1);
  assert.equal(g2.sockets.length, 1, 'no retry loop');
  assert.deepEqual(c2.events.filter(e => e.type === 'refused').map(e => e.reason), ['not_bot_chat']);
  assert.equal(c2.turns().filter(t => t.local).length, 1, 'one note');
  assert.equal(g2.sockets[0].readyState, 3);
});

test('a final refusal ends the mirrored replies it was showing, so none is left spinning', async () => {
  let refuse = false;
  const g = gateway({ refuse: (method) => refuse && method === 'session.resume' ? 'not_bot_chat' : null });
  const c = open(g, { resolve: async () => BOT });
  await pause();
  g.foreignTurn('adm-live', 'long job', { frames: ['start', 'delta:Work'] });
  await pause();
  refuse = true;
  g.sockets[0].drop();
  await pause(60);
  assert.equal(c.turn('m-adm-live').status, 'completed');
  assert.match(c.turns().at(-1).error, /^Live updates stopped/);
});

test('when the gateway can no longer replay the gap, history is reloaded and a turn that ended meanwhile closes', async () => {
  const g = gateway({ since: () => ({ events: [], snapshot_required: true, truncated: true, replay_epoch: 'e2', latest_seq: 50 }) });
  const c = open(g);
  await pause();
  g.foreignTurn('adm-gap', 'q', { frames: ['start', 'delta:A'] });
  await pause();
  g.state.snapshot = { ...g.state.snapshot, running: false, pending: [] }; // it finished while the phone was away
  g.sockets[0].drop();
  await pause(40);
  assert.ok(c.effects.some(e => e.type === 'loadHistory'));
  assert.equal(c.turn('m-adm-gap').status, 'completed', 'the half-shown turn is closed; its text comes from history');
  c.conn.close();
});

test('after an unreplayable gap, a turn still running gets the approvals asked meanwhile and loses those answered elsewhere', async () => {
  const g = gateway({ since: (params) => params.last_sequence === 0 ? { events: [], snapshot_required: false, replay_epoch: 'e1', latest_seq: 0 } : { events: [], snapshot_required: true, truncated: true, replay_epoch: 'e2', latest_seq: 50 } });
  const c = open(g);
  await pause();
  g.foreignTurn('adm-long', 'deploy', { frames: ['start', 'delta:A', 'approval:p-1'] });
  await pause();
  // While the phone was away: p-1 was answered on Desktop, and the turn asked for p-2.
  g.state.snapshot = { ...g.state.snapshot, running: true, pending: [g.row('adm-long', 'deploy')],
    prompts: [{ kind: 'approval', prompt_id: 'p-2', execution_generation: 6, command: 'make deploy', choices: ['once', 'deny'] }] };
  g.sockets[0].drop();
  await pause(40);
  assert.deepEqual(c.approvals().map(a => a.requestId), ['p-1', 'p-2']);
  assert.ok(c.effects.some(e => e.type === 'settled' && e.requestId === 'p-1'));
  assert.equal(c.reply('adm-long').at(-1).approval.requestId, 'p-2');
  assert.equal(c.turn('m-adm-long').status, 'streaming', 'the turn is still running');
  c.conn.close();
});

test('a fresh attach shows only the admissions running now', async () => {
  const g = gateway({ snapshot: { running: true, pending: [{ admission_id: 'adm-now', input_id: 'desk-1', text: 'q', status: 'started', execution_generation: 6, client: DESKTOP },
    { admission_id: 'adm-old', input_id: 'desk-0', text: 'p', status: 'completed', execution_generation: 5, client: DESKTOP }] } });
  const c = open(g);
  await pause();
  assert.deepEqual(c.turns().map(t => t.id), ['mu-adm-now', 'm-adm-now']);
  c.conn.close();
});

test('backgrounding pauses the socket; foregrounding catches up from the replay', async () => {
  const g = gateway();
  const c = open(g);
  await pause();
  c.conn.background(true);
  await pause();
  assert.equal(g.sockets[0].readyState, 3);
  g.foreignTurn('adm-bg', 'while away', { frames: ['start', 'delta:Hi'] });
  await pause(40);
  assert.equal(g.sockets.length, 1, 'no reconnect while paused');
  c.conn.background(false);
  await pause(40);
  assert.equal(g.sockets.length, 2);
  // The turn started while paused: its start is in the replay, so it is shown with its text.
  assert.equal(c.turn('mu-adm-bg').text, 'while away');
  assert.equal(c.text('adm-bg'), 'Hi');
  c.conn.close();
  await pause();
  assert.equal(g.sockets[1].readyState, 3);
});

test('in the background a connection carrying the phone\'s own turn stays open, quietly', async () => {
  const g = gateway({ answer: (method, params, s) => { if (method === 'prompt.submit') { s.after = () => g.publish('message.start', {}, stamp('kb')); return receipt('kb'); } } });
  const c = open(g);
  c.send('long', 'kb');
  await pause(30);
  c.conn.background(true);
  await pause(20);
  assert.equal(g.sockets[0].readyState, 1, 'kept for the running turn');
  g.publish('message.complete', { text: 'done', status: 'complete' }, stamp('kb'));
  await pause();
  assert.equal(c.turn('a-kb').status, 'completed');
  c.conn.close();
});

test('an approval answered from a notification while the connection is paused in the background is sent, then it pauses again', async () => {
  const g = gateway();
  const c = open(g, { requestMs: 300 });
  try {
    await pause();
    g.foreignTurn('adm-n', 'deploy', { frames: ['start', 'approval:p-7'] });
    await pause();
    c.conn.background(true);
    await pause();
    assert.equal(g.sockets[0].readyState, 3, 'paused');
    // "Allow once" on the notification: the app stays in the background.
    await c.conn.approve('adm-n', 'p-7', 6, 'once');
    assert.deepEqual(g.sent.find(f => f.method === 'approval.respond').params, { session_id: BOT, execution_generation: 6, prompt_id: 'p-7', choice: 'once' });
    await pause();
    assert.equal(g.sockets.length, 2);
    assert.equal(g.sockets[1].readyState, 3, 'paused again once it is answered');
  } finally { c.conn.close(); }
});

test('backgrounded while its socket is still opening, the connection pauses once the socket opens instead of attaching', async () => {
  const g = gateway();
  let release; const ready = new Promise(r => { release = r; });
  // The socket opens only once `ready` resolves.
  const slow = (...a) => { const s = g.factory(...a); let handler; Object.defineProperty(s, 'onopen', { configurable: true, get: () => () => { void ready.then(() => handler?.()); }, set: (f) => { handler = f; } }); return s; };
  const c = open(slow);
  try {
    await pause();
    c.conn.background(true); // the phone locks during the open
    release();
    await pause(40);
    assert.equal(g.sockets.length, 1);
    assert.equal(g.sockets[0].readyState, 3, 'closed as soon as it opened');
    assert.ok(!g.sent.some(f => f.method === 'session.resume'), 'never attached in the background');
    assert.ok(!c.events.some(e => e.type === 'status' && e.status === 'live'));
  } finally { c.conn.close(); }
});
