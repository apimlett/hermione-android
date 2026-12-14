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
//   client.capabilities {client}; ping {} -> {pong} (connection-level; a retired owner refuses both)
// One connection per open chat carries all of it (bot-chat-connection.ts); chat-sync.ts reduces the events.
import { fetch as expoFetch } from "expo/fetch";
import { approvalChoices, type ApprovalChoice } from "./chat-model";
import { gatewayActions } from "./chat-sync";
import type { ChatClient, OnAction, StreamHandle } from "./hermes";
import type { TurnInput } from "./run-stream";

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
  /** How often an attached connection asks `ping`, which finds a retired owner's connection; 0: never. */
  probeMs?: number;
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
/** A server-side failure with no refusal reason (-32603 internal error, -32000..-32099 server errors, e.g.
 *  while Hermes restarts): transient, but Hermes may have acted on the request before it failed. */
export class GatewayTransient extends Error {
  constructor(message: string) { super(message); this.name = "GatewayTransient"; }
}
/** Refusals that mean "not now", not "no": Hermes's owner is restarting (`runtime_draining`; the classic CLI's
 *  OWNER_RESTART_REASONS, hermes_cli/gateway_owner_restart.py) or its store is briefly busy
 *  (`storage_unavailable`, which Hermes's own HTTP routes answer 503 for). */
const NOT_NOW = new Set(["runtime_draining", "storage_unavailable"]);
/** The restart policy every request on the Bot Chat connection goes through (bot-chat-connection.ts `ask`; the
 *  attach's own requests through its reconnect loop). How a failed request is asked again:
 *  - "wait": Hermes said "not now" (NOT_NOW) or had a transient server error: on the same connection, after a wait;
 *  - "reconnect": `runtime_retired`: the connection belongs to an owner that retired. Hermes refuses everything on
 *    it and sends it nothing more, but leaves it open ("refuse so the client re-attaches",
 *    gateway/session_controls.py dispatch): on a new connection, attached to the successor;
 *  - "dropped": the connection closed before Hermes answered: once it has re-attached;
 *  - "final": not at all: Hermes's answer, or a Bot Chat refused for good.
 *  A restart refusal comes before Hermes does anything with the request (the classic CLI: "Nothing was
 *  admitted"), so asking again is safe after one. After a dropped connection or a server error Hermes may
 *  already have acted on it: only a request with a key (a submission key, a prompt id, a generation), or a
 *  read, is asked again. */
export function retryOf(e: unknown): "wait" | "reconnect" | "dropped" | "final" {
  if (e instanceof GatewayRpcError) {
    if (e instanceof BotChatRefused) return "final";
    if (e.reason === "runtime_retired") return "reconnect";
    return NOT_NOW.has(e.reason) ? "wait" : "final";
  }
  return e instanceof GatewayTransient ? "wait" : "dropped";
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
        w.reject(new GatewayTransient(`Hermes had a transient error (${String(frame.error.message ?? code)}).`)); return;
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

export { gatewayActions };
export const DEFAULT_BACKOFF = [1000, 2000, 4000, 8000, 15000, 15000, 15000];

const TURNS_ON_CONNECTION = "Shared Bot Chat turns run on the chat's gateway connection (bot-chat-connection.ts).";

/** The shared Bot Chat as a ChatClient: its history (the bridge's transcript read). Turns, answers, Stop
 *  and Steer go over the chat's one gateway connection (BotChatConnection), never a socket of their own. */
export class GatewayChatClient implements ChatClient {
  constructor(private o: SharedChatOptions) {}
  capabilities() { return Promise.resolve({ transport: GATEWAY_PROTOCOL, shared_chat: true }); }
  listSessions(): Promise<unknown> { return Promise.reject(new Error("The shared Bot Chat lists no other sessions.")); }
  createSession(): Promise<string> { return Promise.reject(new Error("The shared Bot Chat is one continuous conversation.")); }
  /** The Bot Chat's newest transcript rows, oldest first ({messages:[{id, role, content, timestamp}]}). */
  messages(_sessionId: string) { return bridgeGet<unknown>(this.o, "/bot-chat/messages?limit=200"); }
  streamTurn(_s: string, _i: TurnInput, onAction: OnAction): StreamHandle {
    queueMicrotask(() => onAction({ type: "done", status: "failed", error: TURNS_ON_CONNECTION }));
    return (() => {}) as StreamHandle;
  }
  steer(): Promise<void> { return Promise.reject(new Error(TURNS_ON_CONNECTION)); }
  approve(): Promise<unknown> { return Promise.reject(new Error(TURNS_ON_CONNECTION)); }
  clarify(): Promise<unknown> { return Promise.reject(new Error(TURNS_ON_CONNECTION)); }
  stop(): Promise<unknown> { return Promise.reject(new Error(TURNS_ON_CONNECTION)); }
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
