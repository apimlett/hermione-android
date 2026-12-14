// Live mirroring of the shared Bot Chat: while the chat is open, turns another surface (Desktop, the
// Webapp, the CLI) sends into the same session appear on the phone as they run. Recognition follows the
// gateway's own multi-surface mechanism: the pending admission rows the owner publishes in session.info
// (gateway/session_authority.py _publish_pending) name each turn's input_id and client, and the CLI paints a
// turn as another surface's when its row is not one of its own submissions
// (hermes_cli/gateway_tools_notify.py viewer_turn_event). Fake sockets: client behaviour only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
execSync('./node_modules/.bin/esbuild src/gateway-chat.ts --bundle --format=esm --platform=node --alias:expo/fetch=./test/fetch-shim.mjs --outfile=node_modules/.cache/poc-shared-chat/gateway-chat-mirror.mjs --log-level=error');
const { GatewayChatClient } = await import('../node_modules/.cache/poc-shared-chat/gateway-chat-mirror.mjs');
const pause = (ms = 20) => new Promise(r => setTimeout(r, ms));
const BOT = 'local-botchat-1';
const KEY = 'bridge-key-' + 'z'.repeat(32);
const DESKTOP = { name: 'hermes-desktop', kind: 'desktop' };

/** A scripted gateway: one session, a replay ring, and a fanout to every attached socket. */
function gateway({ snapshot = {}, ring = [], since, refuse } = {}) {
  const sockets = [], sent = [];
  let seq = ring.length ? ring[ring.length - 1].seq : 0;
  const state = { snapshot: { session_id: BOT, stored_session_id: BOT, messages: [], running: false, replay_epoch: 'e1', subscription_id: 's', execution_generation: 4, pending: [], prompts: [], ...snapshot }, ring };
  const g = {
    sockets, sent, state,
    methods: (i) => sent.filter(f => i === undefined || f.socket === i).map(f => f.method),
    /** Publish a session event to every attached viewer (and the ring). */
    publish(type, payload, stamp = {}) {
      const params = { type, session_id: BOT, payload, replay_epoch: 'e1', seq: ++seq, ...stamp };
      ring.push(params);
      for (const s of sockets) if (s.readyState === 1 && s.attached) s.deliver({ jsonrpc: '2.0', method: 'event', params });
      return params;
    },
    /** Another surface's whole turn: its pending row, then its execution frames. */
    foreignTurn(adm, text, { client = DESKTOP, gen = 6, frames = ['start', 'delta:Desk', 'tool', 'delta:top', 'complete:Desktop'], input = `desk-${adm}`, row = {} } = {}) {
      const st = { admission_id: adm, execution_generation: gen };
      g.publish('session.info', { pending: [{ admission_id: adm, input_id: input, text, status: 'started', execution_generation: gen, client, automation: false, display_kind: null, ...row }], running: true });
      for (const f of frames) g.frame(f, st);
    },
    frame(f, st) {
      const [kind, arg] = f.split(':');
      if (kind === 'start') g.publish('message.start', {}, st);
      if (kind === 'delta') g.publish('message.delta', { text: arg }, st);
      if (kind === 'tool') { g.publish('tool.start', { tool_id: 't', name: 'terminal', preview: 'make' }, st); g.publish('tool.complete', { tool_id: 't', name: 'terminal', summary: 'ok' }, st); }
      if (kind === 'approval') g.publish('approval.request', { kind: 'approval', prompt_id: arg, execution_generation: st.execution_generation, command: 'make deploy', description: '', choices: ['once', 'deny'] }, st);
      if (kind === 'complete') g.publish('message.complete', { text: arg ?? '', status: 'complete' }, st);
    },
    seq: () => seq,
    factory(url, protocols, headers) {
      const s = { url, protocols, headers, readyState: 0, attached: false };
      s.deliver = (frame) => { if (s.readyState === 1) s.onmessage?.({ data: JSON.stringify(frame) }); };
      s.send = (data) => {
        const frame = JSON.parse(data);
        sent.push({ socket: sockets.indexOf(s), ...frame });
        queueMicrotask(() => {
          let result = {};
          const reason = refuse?.(frame.method, frame.params, s);
          if (reason && typeof reason === 'object') { s.deliver({ jsonrpc: '2.0', id: frame.id, error: reason }); return; } // a raw JSON-RPC error
          if (reason) { s.deliver({ jsonrpc: '2.0', id: frame.id, error: { code: 4003, message: reason, data: { reason } } }); return; }
          if (frame.method === 'session.resume') { s.attached = true; result = { ...state.snapshot, last_sequence: seq }; }
          else if (frame.method === 'session.events.since') result = since ? since(frame.params, ring, s) : { events: ring.filter(e => e.seq > frame.params.last_sequence), snapshot_required: false, replay_epoch: 'e1', latest_seq: seq };
          else if (frame.method === 'approval.respond') result = { status: 'resolved' };
          s.deliver({ jsonrpc: '2.0', id: frame.id, result });
        });
      };
      s.close = () => { if (s.readyState === 3) return; s.readyState = 3; queueMicrotask(() => s.onclose?.({ code: 1000 })); };
      s.drop = () => { s.readyState = 3; s.attached = false; s.onclose?.({ code: 1006 }); };
      sockets.push(s);
      queueMicrotask(() => { s.readyState = 1; s.onopen?.(); });
      return s;
    },
  };
  return g;
}
const client = (g, extra = {}) => new GatewayChatClient({ bridgeUrl: 'https://host.example.ts.net/bridge', bridgeKey: KEY, profile: 'mobile-demo', socketFactory: g.factory, backoff: [1, 1, 1], ...extra });
// `attached` (each fresh attach's running admissions) is kept apart: most tests follow the turn events.
const watch = (g) => { const events = [], attached = []; const h = client(g).watch(BOT, (e) => (e.type === 'attached' ? attached : events).push(e)); return { h, events, attached }; };
const kinds = (events) => events.map(e => e.type === 'actions' ? e.actions.map(a => a.type).join('+') : e.type);
const text = (events, adm) => events.filter(e => e.type === 'actions' && e.admissionId === adm).flatMap(e => e.actions).filter(a => a.type === 'delta').map(a => a.text).join('');

test('a turn sent from Desktop appears live: prompt, streaming text, tool progress, completion', async () => {
  const g = gateway();
  const { h, events } = watch(g);
  await pause();
  assert.deepEqual(g.sockets[0].protocols, ['hermes-gateway-v1']);
  assert.deepEqual(g.sent.find(f => f.method === 'client.capabilities').params, { client: { name: 'hermione-android', kind: 'mobile' } });
  g.foreignTurn('adm-d1', 'deploy the site');
  await pause();
  assert.deepEqual(events[0], { type: 'turn', admissionId: 'adm-d1', text: 'deploy the site', client: DESKTOP, inFlight: false });
  assert.deepEqual(kinds(events), ['turn', 'delta', 'tool', 'tool', 'delta', 'final+done']);
  assert.equal(text(events, 'adm-d1'), 'Desktop');
  h.close();
});

test('approvals and clarifications of a Desktop turn reach the phone and are answered on the watch socket', async () => {
  const g = gateway();
  const c = client(g); const events = [];
  const h = c.watch(BOT, (e) => events.push(e));
  await pause();
  g.foreignTurn('adm-d2', 'clean up', { frames: ['start', 'approval:p-9'] });
  await pause();
  const approval = events.flatMap(e => e.actions ?? []).find(a => a.type === 'approval').approval;
  assert.deepEqual([approval.runId, approval.requestId, approval.generation, approval.detail], ['adm-d2', 'p-9', 6, 'make deploy']);
  await c.approve('adm-d2', 'p-9', 6, 'once');
  const respond = g.sent.find(f => f.method === 'approval.respond');
  assert.equal(respond.socket, 0, 'answered on the watch socket, no extra connection');
  assert.deepEqual(respond.params, { session_id: BOT, execution_generation: 6, prompt_id: 'p-9', choice: 'once' });
  assert.equal(g.sockets.length, 1);
  g.publish('approval.settled', { prompt_id: 'p-9', execution_generation: 6 }, { admission_id: 'adm-d2', execution_generation: 6 });
  await pause();
  assert.deepEqual(events.at(-1).actions, [{ type: 'settled', requestId: 'p-9', generation: 6 }]);
  h.close();
});

test("the phone's own turns are never mirrored, even when its pending row arrives before the submit returns", async () => {
  const g = gateway();
  const c = client(g);
  const { h, events } = (() => { const events = []; return { h: c.watch(BOT, (e) => e.type !== 'attached' && events.push(e)), events }; })();
  await pause();
  // The phone marks its submission as its own before sending it (as the CLI's mark_own does).
  c.streamTurn(BOT, 'from the phone', () => {}, { key: 'phone-key-1' });
  await pause();
  g.foreignTurn('adm-phone', 'from the phone', { input: 'phone-key-1', client: { name: 'hermione-android', kind: 'mobile' } });
  await pause();
  assert.deepEqual(events, []);
  // An admission the phone learned from its own receipt is skipped even without a row.
  GatewayChatClient.markOwnAdmission('adm-own-2');
  g.frame('start', { admission_id: 'adm-own-2', execution_generation: 7 });
  g.frame('complete:x', { admission_id: 'adm-own-2', execution_generation: 7 });
  await pause();
  assert.deepEqual(events, []);
  h.close();
});

test('a frame that arrives before its pending row is held until the row says whose turn it is', async () => {
  const g = gateway();
  const { h, events } = watch(g);
  await pause();
  const st = { admission_id: 'adm-late', execution_generation: 8 };
  g.frame('start', st); g.frame('delta:Hi', st);
  await pause();
  assert.deepEqual(events, []);
  g.publish('session.info', { pending: [{ admission_id: 'adm-late', input_id: 'tui-1', text: 'late row', status: 'started', client: { name: 'hermes', kind: 'tui' } }] });
  await pause();
  assert.deepEqual(kinds(events), ['turn', 'delta']);
  assert.equal(events[0].client.kind, 'tui');
  h.close();
});

test('automation and hidden turns show the reply without inventing a user message', async () => {
  const g = gateway();
  const { h, events } = watch(g);
  await pause();
  g.foreignTurn('adm-auto', '[IMPORTANT: Background process finished]', { row: { automation: true } });
  g.foreignTurn('adm-hidden', 'model-only text', { row: { display_kind: 'hidden' } });
  await pause();
  assert.deepEqual(events.filter(e => e.type === 'turn').map(e => e.text), ['', '']);
  h.close();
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
  const { h, events } = watch(g);
  await pause();
  assert.deepEqual(events[0], { type: 'turn', admissionId: 'adm-run', text: 'long job', client: DESKTOP, inFlight: true });
  assert.deepEqual(g.sent.find(f => f.method === 'session.events.since').params, { session_id: BOT, last_sequence: 0, replay_epoch: 'e1' });
  const approvals = events.flatMap(e => e.actions ?? []).filter(a => a.type === 'approval');
  assert.equal(approvals.length, 1, 'the open prompt is shown once (ring and snapshot agree)');
  g.frame('delta:ing', st); g.frame('complete:Working', st);
  await pause();
  assert.equal(text(events, 'adm-run'), 'Working');
  assert.equal(events.at(-1).actions.at(-1).type, 'done');
  h.close();
});

test('the in-flight backfill arrives as one batch that replaces what a reopened chat already shows', async () => {
  const st = { admission_id: 'adm-run', execution_generation: 6 };
  const ring = [
    { type: 'message.start', session_id: BOT, payload: {}, replay_epoch: 'e1', seq: 1, ...st },
    { type: 'message.delta', session_id: BOT, payload: { text: 'Hello ' }, replay_epoch: 'e1', seq: 2, ...st },
    { type: 'message.delta', session_id: BOT, payload: { text: 'wor' }, replay_epoch: 'e1', seq: 3, ...st },
  ];
  const g = gateway({ ring, snapshot: { running: true, execution_generation: 6,
    pending: [{ admission_id: 'adm-run', input_id: 'desk-y', text: 'job', status: 'started', execution_generation: 6, client: DESKTOP }] } });
  const { h, events } = watch(g);
  await pause();
  const batches = events.filter(e => e.type === 'actions');
  assert.equal(batches.length, 1);
  assert.equal(batches[0].replace, true);
  assert.equal(text(events, 'adm-run'), 'Hello wor');
  h.close();
});

test('a transient JSON-RPC error (internal error) on re-attach is retried, not treated as a refusal', async () => {
  let fails = 1;
  const g = gateway({ refuse: (method) => method === 'session.resume' && fails-- > 0 ? { code: -32603, message: 'Internal error' } : null });
  const events = [];
  const h = client(g).watch(BOT, (e) => events.push(e));
  await pause(60);
  assert.ok(!events.some(e => e.type === 'refused'), 'not a refusal');
  assert.ok(g.sockets.length >= 2, 'reconnected');
  assert.equal(g.sockets.at(-1).attached, true);
  h.close();
});

test('a dropped connection reconnects and replays what was missed exactly once', async () => {
  const g = gateway();
  const { h, events } = watch(g);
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
  assert.equal(text(events, 'adm-net'), 'ABC');
  assert.equal(events.filter(e => e.type === 'turn').length, 1);
  h.close();
});

test('a live frame that beats the replay on reconnect does not hide the replayed frames', async () => {
  let g;
  g = gateway({ since: (params, ring, s) => {
    // The gateway sends a live frame before it answers the replay (seq above the missed ones).
    const d = g.publish('message.delta', { text: 'D' }, { admission_id: 'adm-race', execution_generation: 6 });
    s.deliver({ jsonrpc: '2.0', method: 'event', params: d });
    return { events: ring.filter(e => e.seq > params.last_sequence && e !== d), snapshot_required: false, replay_epoch: 'e1', latest_seq: d.seq };
  } });
  const { h, events } = watch(g);
  await pause();
  const st = { admission_id: 'adm-race', execution_generation: 6 };
  g.foreignTurn('adm-race', 'q', { frames: ['start', 'delta:A'] });
  await pause();
  g.sockets[0].drop();
  g.frame('delta:B', st); g.frame('delta:C', st); // published while the phone was away
  await pause(40);
  assert.equal(text(events, 'adm-race'), 'ABCD');
  h.close();
});

test('after a compaction the mirror re-attaches by the root id, not the stale segment, and reloads history', async () => {
  const ROOT = 'local-root';
  let g;
  g = gateway({ refuse: (method, params, s) => g.sockets.indexOf(s) >= 1 && params.session_id === BOT ? 'not_bot_chat' : null });
  const events = [];
  let resolved = 0;
  const h = client(g, { resolve: async () => { resolved++; return ROOT; } }).watch(ROOT, (e) => events.push(e));
  await pause();
  assert.deepEqual(g.sent.find(f => f.method === 'session.resume').params, { session_id: ROOT, omit_messages: true });
  g.state.snapshot = { ...g.state.snapshot, session_id: 'local-tip-2', stored_session_id: 'local-tip-2' }; // compaction
  g.sockets[0].drop();
  await pause(40);
  assert.equal(g.sockets.length, 2, 'one reconnect, no retry loop');
  assert.deepEqual(g.sent.filter(f => f.socket === 1 && f.method === 'session.resume').map(f => f.params.session_id), [ROOT]);
  assert.ok(events.some(e => e.type === 'resync'));
  assert.equal(resolved, 0, 'the root still resolves: no lookup needed');
  h.close();
});

test('a Bot Chat replaced on the server is looked up again; one still refused stops the mirror with a reason', async () => {
  const NEW = 'local-botchat-new';
  let g;
  g = gateway({ refuse: (method, params, s) => g.sockets.indexOf(s) >= 1 && params.session_id === BOT ? 'not_bot_chat' : null });
  const events = [];
  let resolved = 0;
  const h = client(g, { resolve: async () => { resolved++; return NEW; } }).watch(BOT, (e) => events.push(e));
  await pause();
  g.sockets[0].drop();
  await pause(40);
  assert.equal(resolved, 1);
  assert.equal(g.sockets.length, 2);
  assert.deepEqual(g.sent.filter(f => f.socket === 1 && f.method === 'session.resume').map(f => f.params.session_id), [BOT, NEW]);
  assert.ok(events.some(e => e.type === 'resync'));
  h.close();

  // The lookup names the same chat the relay refuses: permanent. Say so once, never retry.
  const g2 = gateway({ refuse: (method) => method === 'session.resume' ? 'not_bot_chat' : null });
  const events2 = [];
  let resolved2 = 0;
  client(g2, { resolve: async () => { resolved2++; return BOT; } }).watch(BOT, (e) => events2.push(e));
  await pause(60);
  assert.equal(resolved2, 1);
  assert.equal(g2.sockets.length, 1, 'no retry loop');
  assert.deepEqual(events2.map(e => [e.type, e.reason]), [['refused', 'not_bot_chat']]);
  assert.equal(g2.sockets[0].readyState, 3);
});

test('a final refusal ends the mirrored replies it was showing, so none is left spinning', async () => {
  let refuse = false;
  const g = gateway({ refuse: (method) => refuse && method === 'session.resume' ? 'not_bot_chat' : null });
  const events = [];
  client(g, { resolve: async () => BOT }).watch(BOT, (e) => events.push(e));
  await pause();
  g.foreignTurn('adm-live', 'long job', { frames: ['start', 'delta:Work'] });
  await pause();
  refuse = true;
  g.sockets[0].drop();
  await pause(60);
  const doneAt = events.findIndex(e => e.type === 'actions' && e.admissionId === 'adm-live' && e.actions.some(a => a.type === 'done'));
  const refusedAt = events.findIndex(e => e.type === 'refused');
  assert.ok(refusedAt > -1);
  assert.ok(doneAt > -1 && doneAt < refusedAt, 'the reply ends before the refusal note');
});

test('when the gateway can no longer replay the gap, the app is told to reload history', async () => {
  const g = gateway({ since: () => ({ events: [], snapshot_required: true, truncated: true, replay_epoch: 'e2', latest_seq: 50 }) });
  const { h, events } = watch(g);
  await pause();
  g.foreignTurn('adm-gap', 'q', { frames: ['start', 'delta:A'] });
  await pause();
  g.state.snapshot = { ...g.state.snapshot, running: false, pending: [] }; // it finished while the phone was away
  g.sockets[0].drop();
  await pause(40);
  assert.ok(events.some(e => e.type === 'resync'));
  const done = events.filter(e => e.type === 'actions' && e.admissionId === 'adm-gap').flatMap(e => e.actions).filter(a => a.type === 'done');
  assert.equal(done.length, 1, 'the half-shown turn is closed; its text comes from history');
  h.close();
});

test('after an unreplayable gap, a turn still running gets the approvals asked meanwhile and loses those answered elsewhere', async () => {
  const g = gateway({ since: () => ({ events: [], snapshot_required: true, truncated: true, replay_epoch: 'e2', latest_seq: 50 }) });
  const { h, events } = watch(g);
  await pause();
  g.foreignTurn('adm-long', 'deploy', { frames: ['start', 'delta:A', 'approval:p-1'] });
  await pause();
  const row = { admission_id: 'adm-long', input_id: 'desk-adm-long', text: 'deploy', status: 'started', execution_generation: 6, client: DESKTOP };
  // While the phone was away: p-1 was answered on Desktop, and the turn asked for p-2.
  g.state.snapshot = { ...g.state.snapshot, running: true, pending: [row],
    prompts: [{ kind: 'approval', prompt_id: 'p-2', execution_generation: 6, command: 'make deploy', choices: ['once', 'deny'] }] };
  g.sockets[0].drop();
  await pause(40);
  const acts = events.filter(e => e.type === 'actions' && e.admissionId === 'adm-long').flatMap(e => e.actions);
  assert.deepEqual(acts.filter(a => a.type === 'approval').map(a => a.approval.requestId), ['p-1', 'p-2']);
  assert.deepEqual(acts.filter(a => a.type === 'settled').map(a => a.requestId), ['p-1']);
  assert.ok(!acts.some(a => a.type === 'done'), 'the turn is still running');
  h.close();
});

test('every fresh attach names the running admissions, so the app can end replies left running by a closed mirror', async () => {
  const g = gateway({ snapshot: { running: true, pending: [{ admission_id: 'adm-now', input_id: 'desk-1', text: 'q', status: 'started', execution_generation: 6, client: DESKTOP },
    { admission_id: 'adm-old', input_id: 'desk-0', text: 'p', status: 'completed', execution_generation: 5, client: DESKTOP }] } });
  const { h, attached } = watch(g);
  await pause();
  assert.deepEqual(attached, [{ type: 'attached', running: ['adm-now'] }]);
  h.close();
});

test('backgrounding pauses the socket; foregrounding catches up from the replay', async () => {
  const g = gateway();
  const { h, events } = watch(g);
  await pause();
  h.pause();
  await pause();
  assert.equal(g.sockets[0].readyState, 3);
  g.foreignTurn('adm-bg', 'while away', { frames: ['start', 'delta:Hi'] });
  await pause(40);
  assert.equal(g.sockets.length, 1, 'no reconnect while paused');
  h.resume();
  await pause(40);
  assert.equal(g.sockets.length, 2);
  // The turn started while paused: its start is in the replay, so it is shown with its text.
  assert.deepEqual(kinds(events), ['turn', 'delta']);
  assert.equal(events[0].text, 'while away');
  h.close();
  await pause();
  assert.equal(g.sockets[1].readyState, 3);
});
