// Test harness for the shared Bot Chat: a scripted gateway behind fake sockets (one session, a replay ring
// and a fanout to every attached socket) and a chat driven by the real BotChatConnection + chat-sync
// reducer, the way app-state wires them. Fake sockets: client behaviour only, not live Hermes.
import { execSync } from 'node:child_process';
import { rmSync } from 'node:fs';
// One bundle directory per process: the test files that use this harness run in parallel, and one must never
// import a bundle another is rewriting.
const out = `node_modules/.cache/poc-shared-chat/h-${process.pid}`;
// Fixed command strings (no input: fixed file names and this process's numeric pid): bundle the TypeScript sources for node.
for (const f of ['gateway-chat', 'bot-chat-connection', 'chat-sync'])
  execSync(`./node_modules/.bin/esbuild src/${f}.ts --bundle --format=esm --platform=node --alias:expo/fetch=./test/fetch-shim.mjs --outfile=${out}/h-${f}.mjs --log-level=error`);
export const gw = await import(`../${out}/h-gateway-chat.mjs`);
export const { BotChatConnection, TEXT_ONLY } = await import(`../${out}/h-bot-chat-connection.mjs`);
export const { reduceChat } = await import(`../${out}/h-chat-sync.mjs`);
rmSync(out, { recursive: true, force: true });

export const pause = (ms = 20) => new Promise(r => setTimeout(r, ms));
export const BOT = 'local-botchat-1';
export const KEY = 'bridge-key-' + 'z'.repeat(32);
export const DESKTOP = { name: 'hermes-desktop', kind: 'desktop' };

/** `answer(method, params, socket, g)` overrides a reply: a result object, `{ error: reason }` (a refusal),
 *  `{ error: '__internal' }` (a transient -32603), or undefined for the default. `socket.after` runs
 *  once the reply is delivered. `refuse(method, params, socket)` returns a reason or a raw JSON-RPC error. */
export function gateway({ snapshot = {}, ring = [], since, refuse, answer } = {}) {
  const sockets = [], sent = [];
  let seq = ring.length ? ring[ring.length - 1].seq : 0;
  const state = { snapshot: { session_id: BOT, stored_session_id: BOT, messages: [], running: false, replay_epoch: 'e1', subscription_id: 's', execution_generation: 4, pending: [], prompts: [], ...snapshot }, ring };
  const g = {
    sockets, sent, state,
    methods: (i) => sent.filter(f => i === undefined || f.socket === i).map(f => f.method),
    setSeq: (v) => { seq = v; },
    seq: () => seq,
    /** A session event to every attached viewer (and the ring). */
    publish(type, payload, stamp = {}) {
      const params = { type, session_id: BOT, payload, replay_epoch: 'e1', seq: ++seq, ...stamp };
      ring.push(params);
      for (const s of sockets) if (s.readyState === 1 && s.attached) s.deliver({ jsonrpc: '2.0', method: 'event', params });
      return params;
    },
    /** Another surface's whole turn: its pending row, then its execution frames. */
    foreignTurn(adm, text, { client = DESKTOP, gen = 6, frames = ['start', 'delta:Desk', 'tool', 'delta:top', 'complete:Desktop'], input = `desk-${adm}`, row = {} } = {}) {
      g.publish('session.info', { pending: [g.row(adm, text, { client, gen, input, ...row })], running: true });
      for (const f of frames) g.frame(f, { admission_id: adm, execution_generation: gen });
    },
    row: (adm, text, { client = DESKTOP, gen = 6, input = `desk-${adm}`, status = 'started', ...rest } = {}) =>
      ({ admission_id: adm, input_id: input, text, status, execution_generation: gen, client, automation: false, display_kind: null, ...rest }),
    frame(f, st) {
      const [kind, arg] = f.split(':');
      if (kind === 'start') g.publish('message.start', {}, st);
      if (kind === 'delta') g.publish('message.delta', { text: arg }, st);
      if (kind === 'tool') { g.publish('tool.start', { tool_id: 't', name: 'terminal', preview: 'make' }, st); g.publish('tool.complete', { tool_id: 't', name: 'terminal', summary: 'ok' }, st); }
      if (kind === 'approval') g.publish('approval.request', { kind: 'approval', prompt_id: arg, execution_generation: st.execution_generation, command: 'make deploy', description: '', choices: ['once', 'deny'] }, st);
      if (kind === 'complete') g.publish('message.complete', { text: arg ?? '', status: 'complete' }, st);
    },
    factory(url, protocols, headers) {
      const s = { url, protocols, headers, readyState: 0, attached: false };
      s.deliver = (frame) => { if (s.readyState === 1) s.onmessage?.({ data: JSON.stringify(frame) }); };
      s.send = (data) => {
        const frame = JSON.parse(data);
        sent.push({ socket: sockets.indexOf(s), ...frame });
        queueMicrotask(() => {
          if (s.readyState !== 1) return;
          const reason = refuse?.(frame.method, frame.params, s);
          if (reason && typeof reason === 'object') { s.deliver({ jsonrpc: '2.0', id: frame.id, error: reason }); return; }
          if (reason) { s.deliver({ jsonrpc: '2.0', id: frame.id, error: { code: 4003, message: reason, data: { reason } } }); return; }
          let result = answer?.(frame.method, frame.params, s, g);
          if (result?.error === '__internal') { s.deliver({ jsonrpc: '2.0', id: frame.id, error: { code: -32603, message: 'Internal error' } }); return; }
          if (result?.error) { s.deliver({ jsonrpc: '2.0', id: frame.id, error: { code: 4001, message: result.error, data: { reason: result.error } } }); return; }
          if (result === undefined) {
            if (frame.method === 'session.resume') result = { ...state.snapshot, last_sequence: seq };
            else if (frame.method === 'session.events.since') result = since ? since(frame.params, ring, s) : { events: ring.filter(e => e.seq > frame.params.last_sequence), snapshot_required: false, replay_epoch: 'e1', latest_seq: seq };
            else if (frame.method === 'prompt.submit') result = receipt(frame.params.submission_id);
            else if (frame.method === 'approval.respond' || frame.method === 'clarify.respond') result = { status: 'resolved' };
            else if (frame.method === 'session.interrupt') result = { execution_generation: frame.params.execution_generation, execution_state: 'idle' };
            else if (frame.method === 'session.steer') result = { status: 'queued', text: frame.params.text };
            else result = {};
          }
          if (frame.method === 'session.resume') s.attached = true;
          s.deliver({ jsonrpc: '2.0', id: frame.id, result });
          const after = s.after; s.after = null; after?.();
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
export const receipt = (key, extra = {}) => ({ admission_id: `adm-${key}`, ref: { profile_id: 'p', session_id: BOT }, sequence: 1, status: 'started', outcome: null, authority_epoch: 1, execution_generation: 5, ...extra });
export const stamp = (key, gen = 5) => ({ admission_id: `adm-${key}`, execution_generation: gen });
/** A socket factory whose connections never open (the relay can't be reached). */
export const down = () => { const s = { readyState: 0, send() {}, close() {} }; queueMicrotask(() => s.onclose?.({ code: 1006 })); return s; };

/** An open Bot Chat: the real connection feeding the real reducer, as app-state does. */
export function open(g, extra = {}) {
  let n = 0;
  const c = { state: { turns: [], busy: false }, effects: [], events: [] };
  const host = { dispatch: (ev) => { c.events.push(ev); const r = reduceChat(c.state, ev, () => `x${n++}`); c.state = r.chat; c.effects.push(...r.effects); }, chat: () => c.state };
  const { root, ...opts } = extra;
  // probeMs 0: no liveness pings unless a test asks for them (they would add requests to every test's log).
  c.conn = new BotChatConnection({ bridgeUrl: 'https://host.example.ts.net/bridge', bridgeKey: KEY, profile: 'mobile-demo', socketFactory: g.factory ?? g, backoff: [1, 1, 1], probeMs: 0, ...opts }, root ?? BOT, host).start();
  c.send = (text, key) => {
    const id = `a-${key}`;
    c.state = { ...c.state, turns: [...c.state.turns, { id: `u-${key}`, role: 'user', text }, { id, role: 'assistant', text: '', steps: [], status: 'streaming', prompt: text, key }] };
    c.conn.send(id, text, key);
    return id;
  };
  c.turn = (id) => c.state.turns.find(t => t.id === id);
  c.turns = () => c.state.turns;
  c.reply = (adm) => c.state.turns.filter(t => t.role === 'assistant' && t.runId === adm);
  c.text = (adm) => c.reply(adm).map(t => t.text).join('');
  c.approvals = () => c.effects.filter(e => e.type === 'approval').map(e => e.approval);
  return c;
}
