// The shared Bot Chat: the phone chats in the profile's canonical "Bot Chat", the same Hermes session
// Hermes Desktop and the Webapp show, instead of a separate api_server session.
//
// Why not /v1/runs: the API server refuses to run turns in a session another surface owns (409
// permission_denied; hermes-agent docs user-guide/features/api-server.md, "API sessions are their own
// sessions") and points such clients at the gateway WebSocket (a prompt.submit on the shared session).
// That socket speaks hermes-gateway-v1 (tui_gateway/contracts; Desktop and the Webapp use it). The phone
// reaches it through hermes-bridge's relay (/v1/profiles/<p>/bot-chat/socket, bridge key), which binds the
// socket to that profile's Bot Chat and filters what may be sent (see the bridge's relay.py).
//
// Wire (all JSON-RPC 2.0 on one socket; shapes from gateway/session_controls.py):
//   session.resume {session_id} | {title:"Bot Chat"} -> snapshot {session_id, messages, running,
//     execution_generation, prompts, replay_epoch, last_sequence, queue_held?}
//   prompt.submit {session_id, text, submission_id} -> admission {admission_id, status, execution_generation}
//   events: {method:"event", params:{type, session_id, payload, seq, replay_epoch, admission_id?, execution_generation?}}
//   approval.respond / clarify.respond {session_id, execution_generation, prompt_id, choice|answer}
//   session.interrupt {session_id, execution_generation, hold_queue?}; session.steer {..., text}
//   session.events.since {session_id, last_sequence, replay_epoch} -> {events, snapshot_required}
//   prompt.receipt {session_id, admission_id, include_result} -> {status: queued|started|unknown|terminal, outcome}
import { fetch as expoFetch } from "expo/fetch";
import { approvalChoices, type ApprovalChoice, toAction, type TurnAction } from "./chat-model";
import type { ChatClient, OnAction, StreamHandle } from "./hermes";
import type { TurnInput } from "./run-stream";
import { BotChatMirror, type MirrorEvent, type MirrorHandle } from "./bot-chat-mirror";
export type { MirrorEvent, MirrorHandle } from "./bot-chat-mirror";

export const GATEWAY_PROTOCOL = "hermes-gateway-v1";
/** The phone's label on the gateway (``client.capabilities``; attribution only). ``kind: "mobile"`` is a
 *  kind Hermes knows (tui_gateway/contracts/common.py CanonicalClientIdentity), so Desktop and the CLI
 *  show the phone's turns as "continued on Mobile". */
export const SHARED_CHAT_CLIENT = { name: "hermione-android", kind: "mobile" };

export type SocketLike = {
  readyState: number;
  send(data: string): void;
  close(code?: number): void;
  onopen?: (() => void) | null;
  onmessage?: ((e: { data: unknown }) => void) | null;
  onclose?: ((e: { code?: number }) => void) | null;
  onerror?: ((e: unknown) => void) | null;
};
/** React Native's WebSocket takes headers as a third argument (Android/iOS). */
export type SocketFactory = (url: string, protocols: string[], headers: Record<string, string>) => SocketLike;
export const defaultSocketFactory: SocketFactory = (url, protocols, headers) =>
  new (globalThis as any).WebSocket(url, protocols, { headers }) as SocketLike;

export type SharedChatOptions = {
  bridgeUrl: string; bridgeKey: string; profile: string;
  /** Cloudflare Access service token, sent the way bridge.ts sends it when both are set. */
  cfClientId?: string; cfClientSecret?: string;
  socketFactory?: SocketFactory;
  fetchImpl?: (url: string, init: any) => Promise<Response>;
  /** Looks the Bot Chat up again, dropping any cached id (LiveBackend's cache); default: GET /bot-chat. */
  resolve?: () => Promise<string>;
  /** Waits between reconnect attempts; their count is the retry budget. */
  backoff?: number[];
  /** Per-request deadline on the socket. */
  requestMs?: number;
};

/** The Origin the app's sockets send. React Native on Android adds a default https Origin unless one is
 *  given (WebSocketModule), and the bridge refuses web origins, so the app names itself with a non-web one. */
export const APP_ORIGIN = "android-app://hermione";

/** The bridge key, plus the Cloudflare Access service token when one is configured (as bridge.ts). */
export function bridgeHeaders(o: Pick<SharedChatOptions, "bridgeKey" | "cfClientId" | "cfClientSecret">): Record<string, string> {
  const h: Record<string, string> = { Authorization: `Bearer ${o.bridgeKey}` };
  if (o.cfClientId && o.cfClientSecret) { h["CF-Access-Client-Id"] = o.cfClientId; h["CF-Access-Client-Secret"] = o.cfClientSecret; }
  return h;
}

async function bridgeGet<T>(o: SharedChatOptions, path: string): Promise<T> {
  const f = o.fetchImpl ?? ((u: string, i: any) => expoFetch(u, i) as unknown as Promise<Response>);
  const res = await f(`${o.bridgeUrl.replace(/\/+$/, "")}/v1/profiles/${encodeURIComponent(o.profile)}${path}`,
    { headers: { ...bridgeHeaders(o), Accept: "application/json" } });
  const text = await res.text();
  let body: any = null; try { body = text ? JSON.parse(text) : null; } catch {}
  if (!res.ok) { const e: any = new Error(body?.error?.message ?? `HTTP ${res.status}`); e.status = res.status; e.code = body?.error?.code; throw e; }
  return body as T;
}

export function botChatSocketUrl(bridgeUrl: string, profile: string): string {
  return `${bridgeUrl.replace(/\/+$/, "").replace(/^http/, "ws")}/v1/profiles/${encodeURIComponent(profile)}/bot-chat/socket`;
}

/** A refusal from the relay or Hermes: `reason` is the gateway's or bridge's reason code. */
export class GatewayRpcError extends Error {
  constructor(public reason: string, public detail?: string) { super(detail || reason); this.name = "GatewayRpcError"; }
}
/** The Bot Chat can't be reached any more, even after looking it up again: retrying won't help. */
export class BotChatRefused extends GatewayRpcError {
  constructor(reason: string, detail: string) { super(reason, detail); this.name = "BotChatRefused"; }
}
class SocketClosed extends Error {}
const notBotChat = (e: unknown) => e instanceof GatewayRpcError && e.reason === "not_bot_chat";

/** Looks the Bot Chat up again (its stable root id). A 4xx answer (no Bot Chat any more, relay off, key
 *  or profile refused) is final; anything else is a transient failure for the caller's backoff. */
export async function resolveBotChat(o: SharedChatOptions): Promise<string> {
  try {
    if (o.resolve) return await o.resolve();
    const r = await bridgeGet<{ session_id?: string; id?: string }>(o, "/bot-chat");
    const id = r?.id || r?.session_id;
    if (!id) throw new BotChatRefused("bot_chat_missing", "The bridge no longer finds this bot's Bot Chat.");
    return id;
  } catch (e: any) {
    if (e instanceof GatewayRpcError) throw e;
    if (typeof e?.status === "number" && e.status >= 400 && e.status < 500 && e.status !== 429)
      throw new BotChatRefused(String(e.code ?? e.status), String(e.message ?? e));
    throw e;
  }
}

/** A Bot Chat's ids: `root` is stable (the lineage root the bridge's lookup returns as `id`; Hermes resolves
 *  it to the current segment), `tip` is the segment the gateway last named (it changes on compaction). */
export type BotChatIds = { root: string; tip: string };

/** Attaches `sock` to the Bot Chat. With a replay `cursor` (a reconnect) the missed frames are asked first
 *  and then the same id is resumed: the order Hermes's catch-up expects (gateway/session_events.py:201-213).
 *  When the relay says an id isn't the Bot Chat any more (a compaction moved the tip, or the chat was
 *  replaced), the root is resumed instead, then a freshly looked-up id; `moved` says the cursor no longer
 *  applies. A refusal after the fresh lookup is final (BotChatRefused). `ids` null resumes by title. */
export async function attachBotChat(sock: GatewaySocket, o: SharedChatOptions, ids: BotChatIds | null,
  cursor?: { lastSeq: number; epoch?: string }) {
  const resume = (params: Record<string, unknown>) => sock.request<any>("session.resume", { ...params, omit_messages: true });
  let since: any = null, moved = false, snap: any;
  if (!ids) snap = await resume({ title: "Bot Chat" });
  else {
    if (cursor) {
      try { since = await sock.request<any>("session.events.since", { session_id: ids.tip, last_sequence: cursor.lastSeq, ...(cursor.epoch ? { replay_epoch: cursor.epoch } : {}) }); }
      catch (e) { if (!notBotChat(e)) throw e; moved = true; }
    }
    if (cursor && !moved) snap = await resume({ session_id: ids.tip });
    else {
      try { snap = await resume({ session_id: ids.root }); }
      catch (e) {
        if (!notBotChat(e)) throw e;
        const fresh = await resolveBotChat(o);
        if (fresh === ids.root) throw new BotChatRefused("not_bot_chat", "The bridge won't open this bot's Bot Chat any more. Reload the chat, or check the bridge's allowed profiles.");
        ids = { root: fresh, tip: fresh }; moved = true;
        try { snap = await resume({ session_id: fresh }); }
        catch (e2) { if (notBotChat(e2)) throw new BotChatRefused("not_bot_chat", "The bridge refused this bot's Bot Chat."); throw e2; }
      }
    }
  }
  const tip = typeof snap?.session_id === "string" ? snap.session_id : ids?.tip;
  // Resumed onto another segment than the one the replay was asked for (a first compaction keeps the
  // old tip, the root, in scope): that replay's frames are the old segment's, so it's a move.
  if (cursor && ids && tip && tip !== ids.tip) moved = true;
  return { snap, since, moved, ids: tip ? { root: ids?.root ?? tip, tip } : null };
}

/** JSON-RPC over one WebSocket: requests matched by id, events to a listener. */
export class GatewaySocket {
  private next = 0;
  private waiting = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  closed = false;
  onEvent: (params: any) => void = () => {};
  onClose: () => void = () => {};
  private constructor(private sock: SocketLike, private requestMs: number) {}

  static open(o: SharedChatOptions): Promise<GatewaySocket> {
    const factory = o.socketFactory ?? defaultSocketFactory;
    return new Promise((resolve, reject) => {
      let sock: SocketLike;
      try { sock = factory(botChatSocketUrl(o.bridgeUrl, o.profile), [GATEWAY_PROTOCOL], { ...bridgeHeaders(o), Origin: APP_ORIGIN }); }
      catch (e) { reject(e); return; }
      const gs = new GatewaySocket(sock, o.requestMs ?? 20000);
      let opened = false;
      sock.onopen = () => { opened = true; resolve(gs); };
      sock.onmessage = (e) => gs.receive(e.data);
      sock.onerror = () => {};
      sock.onclose = () => { gs.shut(); if (!opened) reject(new SocketClosed("the bridge closed the connection")); };
    });
  }

  private shut() {
    if (this.closed) return;
    this.closed = true;
    for (const [, w] of this.waiting) { clearTimeout(w.timer); w.reject(new SocketClosed("connection closed")); }
    this.waiting.clear();
    this.onClose();
  }

  private receive(data: unknown) {
    let frame: any;
    try { frame = JSON.parse(String(data)); } catch { return; }
    if (frame?.method === "event" && frame.params) { this.onEvent(frame.params); return; }
    const w = typeof frame?.id === "string" ? this.waiting.get(frame.id) : undefined;
    if (!w) return;
    this.waiting.delete(frame.id);
    clearTimeout(w.timer);
    if (frame.error) {
      const data = frame.error.data ?? {};
      // A server-side failure with no refusal reason (-32603 internal error, -32000..-32099 server
      // errors, e.g. while Hermes restarts) is transient: callers back off and retry, not give up.
      const code = Number(frame.error.code);
      if (data.reason === undefined && (code === -32603 || (code <= -32000 && code >= -32099))) {
        w.reject(new Error(`Hermes had a transient error (${String(frame.error.message ?? code)}).`)); return;
      }
      w.reject(new GatewayRpcError(String(data.reason ?? frame.error.message ?? "error"), typeof data.detail === "string" ? data.detail : undefined));
    } else w.resolve(frame.result);
  }

  request<T = any>(method: string, params: Record<string, unknown>): Promise<T> {
    if (this.closed) return Promise.reject(new SocketClosed("connection closed"));
    const id = `m${++this.next}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(id); reject(new SocketClosed(`${method} timed out`)); this.close(); }, this.requestMs);
      this.waiting.set(id, { resolve, reject, timer });
      try { this.sock.send(JSON.stringify({ jsonrpc: "2.0", id, method, params })); }
      catch (e) { clearTimeout(timer); this.waiting.delete(id); reject(new SocketClosed(String((e as Error)?.message ?? e))); }
    });
  }

  close() { try { this.sock.close(1000); } catch {} this.shut(); }
}

/** One gateway event (params of an `event` frame or a replayed one) for the turn `admission` -> actions. */
export function gatewayActions(ev: any, admission: string | undefined): TurnAction[] {
  const p = ev?.payload ?? {};
  const gen = Number(p.execution_generation ?? ev?.execution_generation ?? 0);
  switch (ev?.type) {
    case "message.delta": return typeof p.text === "string" && p.text ? [{ type: "delta", text: p.text }] : [];
    case "message.interim": return typeof p.text === "string" && p.text.trim() ? [{ type: "interim", text: p.text.trim(), alreadyStreamed: p.already_streamed === true }] : [];
    case "reasoning.available": return typeof p.text === "string" && p.text.trim() ? [{ type: "thought", text: p.text }] : [];
    case "tool.start": return [{ type: "tool", phase: "started", tool: String(p.name ?? "tool"), ...(typeof p.preview === "string" ? { preview: p.preview } : {}) }];
    case "tool.complete": return [{ type: "tool", phase: "completed", tool: String(p.name ?? "tool"), ...(typeof p.summary === "string" ? { preview: p.summary } : {}) }];
    case "approval.request": case "clarify.request":
      return toAction(ev.type, JSON.stringify({ ...p, run_id: admission })).filter((a) => a.type === "approval");
    case "approval.settled": case "clarify.settled":
      return typeof p.prompt_id === "string" ? [{ type: "settled", requestId: p.prompt_id, generation: gen }] : [];
    case "approval.cancelled":
      return (Array.isArray(p.request_ids) ? p.request_ids : []).filter((id: unknown) => typeof id === "string").map((id: string) => ({ type: "settled", requestId: id, generation: gen }));
    case "message.complete": {
      const status = String(p.status ?? "complete");
      const text = typeof p.text === "string" ? p.text : "";
      if (status === "complete") return [...(text ? [{ type: "final", text } as TurnAction] : []), { type: "done", status: "completed" }];
      if (status === "interrupted") return [{ type: "done", status: "cancelled" }];
      return [{ type: "done", status: "failed", error: String(p.error ?? p.failure_reason ?? "the turn failed") }];
    }
    default: return [];
  }
}

const TEXT_ONLY = "Images and files can't be sent to the shared Bot Chat from the phone yet. Send the text on its own, or attach it on Hermes Desktop.";
export const DEFAULT_BACKOFF = [1000, 2000, 4000, 8000, 15000, 15000, 15000];

export type LiveTurn = { sock: GatewaySocket | null; sessionId: string; rootId?: string; generation?: number; holdQueue: boolean };

/** ChatClient for the shared Bot Chat. `runId` is the Hermes admission id of the turn. */
export class GatewayChatClient implements ChatClient {
  private static live = new Map<string, LiveTurn>();
  /** The phone's own submissions (submission ids, marked before sending) and admissions: a mirror never
   *  shows these as another surface's turn (the CLI's ``SessionState.mark_own``,
   *  hermes_cli/gateway_connection.py). Bounded, oldest first. */
  private static ownInputs = new Set<string>();
  private static ownAdmissions = new Set<string>();
  static markOwnInput(id: string) { GatewayChatClient.remember(GatewayChatClient.ownInputs, id); }
  static markOwnAdmission(id: string) { GatewayChatClient.remember(GatewayChatClient.ownAdmissions, id); }
  static isOwn(admission: string, inputId?: unknown) {
    return GatewayChatClient.ownAdmissions.has(admission) || (typeof inputId === "string" && GatewayChatClient.ownInputs.has(inputId));
  }
  private static remember(set: Set<string>, id: string) {
    set.add(id);
    while (set.size > 512) set.delete(set.values().next().value as string);
  }
  /** A turn the mirror shows: answers and Stop reuse the mirror's socket. */
  static registerLive(admission: string, turn: LiveTurn) { GatewayChatClient.live.set(admission, turn); }
  static forgetLive(admission: string) { GatewayChatClient.live.delete(admission); }

  /** Live mirror of the Bot Chat (BotChatMirror). */
  watch(sessionId: string, onEvent: (e: MirrorEvent) => void): MirrorHandle {
    return new BotChatMirror(this.o, sessionId, onEvent).start();
  }
  constructor(private o: SharedChatOptions) {}

  private bridge<T>(path: string): Promise<T> { return bridgeGet<T>(this.o, path); }

  capabilities() { return Promise.resolve({ transport: GATEWAY_PROTOCOL, shared_chat: true }); }
  listSessions(): Promise<unknown> { return Promise.reject(new Error("The shared Bot Chat lists no other sessions.")); }
  createSession(): Promise<string> { return Promise.reject(new Error("The shared Bot Chat is one continuous conversation.")); }
  /** The Bot Chat's newest transcript rows, oldest first ({messages:[{role, content, timestamp}]}). */
  messages(_sessionId: string) { return this.bridge<unknown>("/bot-chat/messages?limit=200"); }

  private async attach(ids: BotChatIds | null) {
    const sock = await GatewaySocket.open(this.o);
    // A label for "continued on ..." lines in other surfaces; attribution only, never a grant.
    void sock.request("client.capabilities", { client: SHARED_CHAT_CLIENT }).catch(() => {});
    try { return { sock, ...(await attachBotChat(sock, this.o, ids)) }; }
    catch (e) { sock.close(); throw e; }
  }

  /** The socket of a live turn, or a short-lived attach for an answer that outlived it. */
  /** `ofRun`: `fn` acts on the run's own generation (Stop, Steer). Unwatched, the snapshot's generation
   *  is whatever runs now, maybe another turn: the run's receipt names its own, or says it ended. */
  private async withTurn<T>(runId: string, fn: (sock: GatewaySocket, t: LiveTurn) => Promise<T>, ofRun = false): Promise<T> {
    const t = GatewayChatClient.live.get(runId);
    if (t?.sock && !t.sock.closed) return fn(t.sock, t);
    const root = t?.rootId ?? t?.sessionId;
    const { sock, snap, ids } = await this.attach(root ? { root, tip: root } : null);
    try {
      const sessionId = ids?.tip ?? snap.session_id;
      let generation: number | undefined = t?.generation ?? (ofRun ? undefined : snap.execution_generation);
      if (ofRun && generation === undefined) {
        const rc = await sock.request<any>("prompt.receipt", { session_id: sessionId, admission_id: runId });
        if (rc?.status !== "started" || typeof rc.execution_generation !== "number") throw new Error("This turn already ended.");
        generation = rc.execution_generation;
      }
      return await fn(sock, { sock, sessionId, rootId: ids?.root, generation, holdQueue: "queue_held" in (snap ?? {}) });
    } finally { sock.close(); }
  }

  approve(runId: string, requestId: string, executionGeneration: number, choice: ApprovalChoice) {
    if (!requestId) return Promise.reject(new Error("This approval has no request id; refresh the chat and try again."));
    return this.withTurn(runId, (sock, t) => sock.request("approval.respond", { session_id: t.sessionId, execution_generation: executionGeneration, prompt_id: requestId, choice }));
  }
  clarify(runId: string, requestId: string, executionGeneration: number, answer: string) {
    if (!requestId) return Promise.reject(new Error("This question has no request id; refresh the chat and try again."));
    return this.withTurn(runId, (sock, t) => sock.request("clarify.respond", { session_id: t.sessionId, execution_generation: executionGeneration, prompt_id: requestId, answer }));
  }
  /** A Stop holds the queue behind it (Desktop's Stop does too) where the owner supports it. */
  stop(runId: string) {
    return this.withTurn(runId, (sock, t) => {
      if (t.generation === undefined) throw new Error("The turn hasn't started yet.");
      return sock.request("session.interrupt", { session_id: t.sessionId, execution_generation: t.generation, ...(t.holdQueue ? { hold_queue: true } : {}) });
    }, true);
  }
  async steer(runId: string, text: string) {
    const ack: any = await this.withTurn(runId, (sock, t) => {
      if (t.generation === undefined) throw new Error("The turn hasn't started yet.");
      return sock.request("session.steer", { session_id: t.sessionId, execution_generation: t.generation, text });
    }, true);
    if (ack?.status === "rejected") throw new Error("Hermes didn't take the addition; send it as a new message.");
  }

  streamTurn(sessionId: string, input: TurnInput, onAction: OnAction, opts: { key?: string } = {}): StreamHandle {
    const o = this.o;
    const backoff = o.backoff ?? DEFAULT_BACKOFF;
    let aborted = false, ended = false, background = false, shown = false;
    let wake: (() => void) | null = null;
    let admission: string | undefined;
    let lastSeq = 0, epoch: string | undefined;
    let submitted = false;
    const submissionId = opts.key ?? `hm-${Date.now().toString(36)}`; // one per turn: a retry must reuse it
    const turn: LiveTurn = { sock: null, sessionId, rootId: sessionId, holdQueue: false };
    const promptsShown = new Map<string, number>();
    const emit = (a: TurnAction) => {
      if (ended || aborted) return;
      if (a.type === "done") ended = true;
      if (a.type === "approval") promptsShown.set(a.approval.requestId, a.approval.generation);
      if (a.type === "settled") promptsShown.delete(a.requestId);
      onAction(a);
    };
    const finish = () => { if (admission) GatewayChatClient.live.delete(admission); turn.sock?.close(); };
    // Events can arrive before prompt.submit's receipt names the admission (the turn starts at once):
    // hold them until it does.
    let early: any[] | null = [];
    const handle = (ev: any) => {
      if (ev?.session_id && ev.session_id !== turn.sessionId) return;
      if (early) { early.push(ev); return; }
      const seq = Number(ev?.seq);
      if (Number.isFinite(seq) && seq > 0) { if (epoch === (ev.replay_epoch ?? epoch) && seq <= lastSeq) return; lastSeq = seq; }
      if (typeof ev?.replay_epoch === "string") epoch = ev.replay_epoch;
      // Only this turn: another surface's turns in the same chat reach the phone through history.
      const mine = ev?.admission_id ? ev.admission_id === admission
        : ev?.execution_generation !== undefined && ev.execution_generation === turn.generation;
      if (!mine) return;
      if (typeof ev.execution_generation === "number") turn.generation = ev.execution_generation;
      for (const a of gatewayActions(ev, admission)) emit(a);
      if (ended) finish();
    };
    const sleep = (ms: number) => new Promise<void>((r) => { const t = setTimeout(() => { wake = null; r(); }, ms); wake = () => { clearTimeout(t); wake = null; r(); }; });
    const outcomeAction = (receipt: any): TurnAction[] => {
      if (receipt?.status === "unknown") return [{ type: "done", status: "unknown", code: "unknown_execution",
        error: "Recovery required: Hermes lost track of this turn. It may have done work. Resolve it on Hermes before sending more; don't retry it blindly." }];
      if (receipt?.status !== "terminal") return [];
      const outcome = String(receipt.outcome ?? "");
      const text = typeof receipt.result?.final_response === "string" ? receipt.result.final_response : "";
      if (/interrupt|cancel/.test(outcome)) return [{ type: "done", status: "cancelled" }];
      if (/fail|error/.test(outcome)) return [{ type: "done", status: "failed", error: `the turn ${outcome}` }];
      return [...(text ? [{ type: "final", text } as TurnAction] : []), { type: "done", status: "completed" }];
    };
    const restorePrompts = (snap: any) => {
      if (turn.generation === undefined) return; // not started (queued): any open prompt is another turn's
      const listed = new Set<string>();
      for (const p of Array.isArray(snap?.prompts) ? snap.prompts : []) {
        if (typeof p?.prompt_id !== "string" || p.execution_generation !== turn.generation) continue;
        listed.add(p.prompt_id);
        if (!promptsShown.has(p.prompt_id)) for (const a of gatewayActions({ type: `${p.kind}.request`, payload: p }, admission)) emit(a);
      }
      for (const [id, gen] of [...promptsShown]) if (!listed.has(id)) emit({ type: "settled", requestId: id, generation: gen });
    };

    const connect = async (first: boolean) => {
      const sock = await GatewaySocket.open(this.o);
      turn.sock = sock;
      if (aborted) { sock.close(); return sock; }
      // Live frames wait until the replay is applied: one handled first would raise lastSeq past the
      // replayed frames, and they'd be dropped as already seen.
      let held: any[] | null = [];
      sock.onEvent = (ev) => { if (held) held.push(ev); else handle(ev); };
      const release = () => { const h = held ?? []; held = null; for (const ev of h) handle(ev); };
      void sock.request("client.capabilities", { client: SHARED_CHAT_CLIENT }).catch(() => {});
      const ids = turn.sessionId ? { root: turn.rootId ?? turn.sessionId, tip: turn.sessionId } : null;
      const { snap, since, moved, ids: now } = await attachBotChat(sock, o, ids, first ? undefined : { lastSeq, epoch });
      if (now) { turn.sessionId = now.tip; turn.rootId = now.root; }
      turn.holdQueue = "queue_held" in (snap ?? {});
      if (first) {
        epoch = snap.replay_epoch; lastSeq = Number(snap.last_sequence ?? 0);
        release();
        // A retry after the socket dropped before the receipt: Hermes may already have admitted it.
        // A user Retry of a connection_lost turn is a new stream with the same key: also a resubmit.
        const resubmit = submitted || GatewayChatClient.ownInputs.has(submissionId);
        submitted = true;
        GatewayChatClient.markOwnInput(submissionId); // before sending: its pending row may arrive first
        const r = await sock.request<any>("prompt.submit", { session_id: turn.sessionId, text: input as string, submission_id: submissionId });
        admission = r.admission_id;
        GatewayChatClient.markOwnAdmission(admission!);
        if (typeof r.execution_generation === "number") turn.generation = r.execution_generation;
        emit({ type: "run", runId: admission! });
        GatewayChatClient.live.set(admission!, turn);
        const early_ = early ?? []; early = null;
        for (const ev of early_) handle(ev);
        // A retried submit lands on the admission Hermes already holds (same submission_id), which may
        // have asked for approval meanwhile: this attach's snapshot is the only record of that.
        if (resubmit && turn.generation !== undefined && !ended) restorePrompts(snap);
        for (const a of outcomeAction(r)) emit(a);
        if (ended) finish();
        return sock;
      }
      // Reconnect: replay what was missed (asked before the resume), then live frames, then the
      // snapshot's open prompts, then the receipt.
      if (since && !since.snapshot_required) for (const ev of Array.isArray(since.events) ? since.events : []) handle(ev);
      else if (since && typeof since.replay_epoch === "string") { epoch = since.replay_epoch; lastSeq = Number(since.latest_seq ?? 0); }
      else if (moved) { epoch = snap?.replay_epoch; lastSeq = Number(snap?.last_sequence ?? 0); } // a new segment: the old cursor is void
      release();
      if (ended) return sock;
      restorePrompts(snap);
      const rc = await sock.request<any>("prompt.receipt", { session_id: turn.sessionId, admission_id: admission!, include_result: true });
      if (typeof rc?.execution_generation === "number") turn.generation = rc.execution_generation;
      for (const a of outcomeAction(rc)) emit(a);
      if (ended) finish();
      return sock;
    };

    (async () => {
      if (typeof input !== "string") {
        if (input.some((p) => p.type !== "text")) { emit({ type: "done", status: "failed", code: "attachments_unsupported", error: TEXT_ONLY }); return; }
        input = input.map((p) => (p.type === "text" ? p.text : "")).join("\n");
      }
      let failures = 0, first = true;
      while (!aborted && !ended) {
        let sock: GatewaySocket;
        try { sock = await connect(first); }
        catch (e) {
          turn.sock?.close(); // a half-attached socket is never reused
          if (aborted || ended) return;
          if (e instanceof GatewayRpcError) {
            finish();
            emit({ type: "done", status: "failed", code: e.reason, error: e.detail && e.detail !== e.reason ? e.detail : `Hermes refused the message (${e.reason}).` });
            return;
          }
          if (!background && failures >= backoff.length) {
            emit({ type: "done", status: "failed", code: "connection_lost", error: `Couldn't reach Hermes through the bridge (${(e as Error)?.message ?? e}).` });
            return;
          }
          // A submit that never got its receipt may or may not have been admitted: the retry reuses the
          // same submission_id, which Hermes de-duplicates, so the message is stored once.
          if (!background && !shown && admission) { shown = true; emit({ type: "reconnecting" }); }
          await sleep(backoff[Math.min(failures++, backoff.length - 1)]);
          continue;
        }
        if (admission) first = false;
        failures = 0;
        if (shown) { shown = false; emit({ type: "reconnected" }); }
        if (ended) return;
        await new Promise<void>((r) => { sock.onClose = () => r(); if (sock.closed) r(); });
      }
    })();

    const abort = (() => { aborted = true; wake?.(); finish(); }) as StreamHandle;
    abort.nudge = () => { wake?.(); };
    abort.quiet = (on: boolean) => { background = on; if (on && shown) { shown = false; onAction({ type: "reconnected" }); } };
    return abort;
  }
}

export { approvalChoices };

/** A ChatClient whose implementation is chosen asynchronously (the shared Bot Chat when the bridge
 *  relays it, else the API server); every call waits for the choice. */
export function deferredChat(pick: () => Promise<ChatClient>): ChatClient {
  const via = <T>(f: (c: ChatClient) => Promise<T> | T) => pick().then(f);
  return {
    capabilities: () => via((c) => c.capabilities()),
    listSessions: (limit?: number) => via((c) => c.listSessions(limit)),
    createSession: (title?: string) => via((c) => c.createSession(title)),
    messages: (sessionId: string) => via((c) => c.messages(sessionId)),
    steer: (runId: string, text: string) => via((c) => c.steer(runId, text)),
    approve: (runId: string, requestId: string, gen: number, choice: ApprovalChoice) => via((c) => c.approve(runId, requestId, gen, choice)),
    clarify: (runId: string, requestId: string, gen: number, answer: string) => via((c) => {
      if (!c.clarify) throw new Error("This server can't accept clarification answers from the phone yet.");
      return c.clarify(runId, requestId, gen, answer);
    }),
    stop: (runId: string) => via((c) => c.stop(runId)),
    streamTurn(sessionId: string, input: TurnInput, onAction: OnAction, opts?: { key?: string }): StreamHandle {
      let inner: StreamHandle | null = null, aborted = false, quiet: boolean | undefined;
      pick().then((c) => {
        if (aborted) return;
        inner = c.streamTurn(sessionId, input, onAction, opts);
        if (quiet !== undefined) inner.quiet?.(quiet);
      }).catch((e) => { if (!aborted) onAction({ type: "done", status: "failed", error: String(e?.message ?? e), code: e?.code }); });
      const h = (() => { aborted = true; inner?.(); }) as StreamHandle;
      h.nudge = () => inner?.nudge?.();
      h.quiet = (on: boolean) => { quiet = on; inner?.quiet?.(on); };
      return h;
    },
  };
}
