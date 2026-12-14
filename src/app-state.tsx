// App-wide state: backend (demo or live), the bot roster, and one continuous chat per bot.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { type Backend, type Bot, CommandError, type CommandResult } from "./backend";
import { AppState } from "react-native";
import { buildInput, canSteer, runningTurn } from "./chat-tools";
import { dismissApproval, notifyApproval, notifyDone } from "./notify";
import { type AssistantTurn, applyStream, CHOICE_LABELS, initialTurn, type HistoryMessage, offeredChoices, parseMessages, recoverReply, reduce, retryReusesKey, type ApprovalChoice, type Turn, type TurnAction } from "./chat-model";
import type { StreamHandle } from "./hermes";
import { newRunKey } from "./run-stream";
import { doneHaptic } from "./ui/haptics";
import { type HermesConfig, loadConfig, saveConfig } from "./config";
import { DemoBackend } from "./demo-backend";
import { LiveBackend } from "./live-backend";
import * as Store from "./secure";
import { isGatewayNotice, parseNotice, tidyEscapes } from "./notices";
import { loadTurns, toTurns } from "./history-turns";
import { mergeHistory, reduceChat, type SyncEffect, type SyncEvent } from "./chat-sync";
import type { BotChatHandle } from "./bot-chat-connection";
import type { ChatClient } from "./hermes";
import { splitFiles, withFiles } from "./files";
import { skillDisplay } from "./slash";
import { AppCtx, EMPTY, flushDrafts, live, nextId, plain, raf, setChats, setDraft, setHappy, setLastAt, setPreview, setReactions, setUnread, slice, syncChatState, touch, waitForQueuedReply, retryReason, type BotChat, type Ctx } from "./app-state-hooks";
export { restoreDraft, retryReason, useApp, useAttentionChats, useApprovalBots, useBot, useBusy, useBusyCount, useChat, useDraft, useHasApproval, useLastAt, useMood, usePreview, useReaction, useReconnecting, useTotalUnread, useUnread, useUnreadBots, setDraftText, setListening, resetLive, useActivity } from "./app-state-hooks";
export type { BotChat } from "./app-state-hooks";

const BUILD_DEMO = process.env.EXPO_PUBLIC_DEMO === "1";
const DEMO_KEY = "hermes.demo";
const PRIMARY_KEY = (demo: boolean) => (demo ? "hermes.primary.demo" : "hermes.primary");


export { toTurns };
const previewOf = (m: HistoryMessage) => (m.role === "user" && skillDisplay(m.text) ? skillDisplay(m.text)! : m.role === "user" && isGatewayNotice(m.text) ? parseNotice(m.text).title : plain(tidyEscapes(splitFiles(m.text).text) || "📎 File"));
export function AppProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [config, setConfig] = useState<HermesConfig | null>(null);
  const [demo, setDemoState] = useState(BUILD_DEMO);
  const [bots, setBots] = useState<Bot[]>([]);
  const [botsLoaded, setBotsLoaded] = useState(false);
  const [botsError, setBotsError] = useState<string>();
  const cheerTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const cheer = useCallback((botId: string) => { setHappy((h) => ({ ...h, [botId]: true })); clearTimeout(cheerTimers.current[botId]); cheerTimers.current[botId] = setTimeout(() => setHappy((h) => ({ ...h, [botId]: false })), 1200); }, []);
  const chats = () => live.get().chats;
  const [primaryId, setPrimaryId] = useState<string | undefined>();
  useEffect(() => { void Store.getItem(PRIMARY_KEY(demo)).then((v) => setPrimaryId(v ?? undefined)); }, [demo]);
  const setPrimary = useCallback(async (id: string) => { await Store.setItem(PRIMARY_KEY(demo), id); setPrimaryId(id); cheer(id); }, [demo, cheer]);
  const primary = bots.find((b) => b.id === primaryId)?.id ?? bots[0]?.id;
  const active = useRef<string | null>(null);
  const aborts = useRef<Record<string, StreamHandle>>({});
  const loadGeneration = useRef<Record<string, number>>({});
  const chatLoads = useRef<Record<string, Promise<void>>>({});
  useEffect(() => {
    let mounted = true;
    const initialize = async () => {
      // A SecureStore read can reject on devices where the Android Keystore is unavailable or
      // has been invalidated. Treat either value as absent and still render setup instead of
      // leaving startup as an unhandled rejection.
      const [c, d] = await Promise.all([
        loadConfig().catch(() => null),
        Store.getItem(DEMO_KEY).catch(() => null),
      ]);
      if (!mounted) return;
      setConfig(c);
      if (d === "1") setDemoState(true);
      setReady(true);
    };
    void initialize().catch(() => { if (mounted) setReady(true); });
    return () => { mounted = false; };
  }, []);
  const demoBackend = useMemo(() => new DemoBackend(), []);
  const backend = useMemo<Backend | null>(() => (demo ? demoBackend : config ? new LiveBackend(config) : null), [demo, config, demoBackend]);
  const reloadBots = useCallback(async () => {
    if (!backend) return;
    try { setBots(await backend.listBots()); setBotsError(undefined); }
    catch (e: any) { setBotsError(String(e?.message ?? e)); }
    finally { setBotsLoaded(true); }
  }, [backend]);
  useEffect(() => { setChats(() => ({})); setPreview(() => ({})); setUnread(() => ({})); setBotsLoaded(false); setBotsError(undefined); void reloadBots(); }, [reloadBots]);
  const patchChat = useCallback((botId: string, f: (c: BotChat) => BotChat) => setChats((all) => ({ ...all, [botId]: f(all[botId] ?? EMPTY) })), []);
  const patchTurn = useCallback((botId: string, turnId: string, f: (t: AssistantTurn) => AssistantTurn) => patchChat(botId, (c) => ({ ...c, turns: c.turns.map((t) => (t.id === turnId && t.role === "assistant" ? f(t) : t)) })), [patchChat]);
  const loadChat = useCallback((bot: Bot, force = false): Promise<void> => {
    if (!backend || (!force && chats()[bot.id]?.loaded)) return Promise.resolve();
    const inFlight = chatLoads.current[bot.id];
    if (inFlight && !force) return inFlight;
    const generation = (loadGeneration.current[bot.id] ?? 0) + 1;
    loadGeneration.current[bot.id] = generation;
    if (force) { patchChat(bot.id, () => EMPTY); setPreview((p) => { const { [bot.id]: _, ...rest } = p; return rest; }); }
    if (bot.needsKey) { patchChat(bot.id, (c) => ({ ...c, loaded: true })); setPreview((p) => ({ ...p, [bot.id]: "Tap to set up chat" })); return Promise.resolve(); }
    const task = (async () => {
      try {
        let sessionId = await backend.botChatSession(bot, false);
        let raw: unknown;
        try { raw = await backend.chat(bot).messages(sessionId); }
        catch (e: any) {
          // The saved session id is trusted for the fast path. If it was removed on the server,
          // clear it once and resolve the bot's current chat before surfacing an error.
          if (!backend.forgetSession || (e?.status !== 404 && e?.code !== "session_not_found")) throw e;
          await backend.forgetSession(bot);
          sessionId = await backend.botChatSession(bot);
          raw = await backend.chat(bot).messages(sessionId);
        }
        if (loadGeneration.current[bot.id] !== generation) return;
        const { history, turns } = loadTurns(raw, [], bot.id);
        // Merged by id with whatever the chat already shows (a send made before history arrived stays).
        patchChat(bot.id, (c) => ({ ...c, sessionId, turns: mergeHistory(turns, c.turns), loaded: true, error: undefined }));
        const last = history[history.length - 1];
        if (last) { setPreview((p) => ({ ...p, [bot.id]: previewOf(last) })); if (last.at) touch(bot.id, last.at); }
      } catch (e: any) { if (loadGeneration.current[bot.id] === generation) patchChat(bot.id, (c) => ({ ...c, loaded: true, error: String(e?.message ?? e) })); }
    })();
    chatLoads.current[bot.id] = task;
    void task.finally(() => { if (chatLoads.current[bot.id] === task) delete chatLoads.current[bot.id]; });
    return task;
  }, [backend, patchChat]);
  useEffect(() => { bots.forEach((b) => void loadChat(b)); }, [bots]);
  const appActive = useRef(true);
  const recoverFromHistory = useCallback(async (bot: Bot, sid: string, prompt: string): Promise<string | undefined> => { if (!backend) return undefined; try { return recoverReply(parseMessages(await backend.chat(bot).messages(sid)), prompt); } catch { return undefined; } }, [backend]);

  // The shared Bot Chat (docs/prd/shared-conversation.md, "Sync model v2"): one gateway connection per open
  // chat sends the phone's turns and mirrors every other surface's; chat-sync's reducer is the only thing
  // that turns its events into the chat. A connection stays while the chat is open, while the phone's own
  // turn runs, or while a control (an answer, Stop, Steer) needs it. Connections belong to the backend that
  // opened them: a new backend (a settings save, the demo switch) starts with none, the old ones close, and
  // one still opening then closes as it opens, never kept or reused.
  const { conns, opening, replaced } = useMemo(() => ({ conns: { current: {} as Record<string, BotChatHandle> },
    opening: { current: {} as Record<string, Promise<BotChatHandle | null>> }, replaced: { current: false } }), [backend]);
  useEffect(() => {
    replaced.current = false; // (re)mounted: this backend's connections are the live ones
    return () => { replaced.current = true; for (const h of Object.values(conns.current)) h.close(); conns.current = {}; opening.current = {}; };
  }, [conns, opening, replaced]);
  const holds = useRef<Record<string, number>>({});
  const closeIfIdle = useCallback((botId: string) => {
    const h = conns.current[botId];
    if (h && active.current !== botId && !chats()[botId]?.busy && !holds.current[botId]) { h.close(); delete conns.current[botId]; }
  }, [conns]);
  const syncShared = useCallback(async (bot: Bot) => {
    if (!backend) return;
    try {
      const sid = chats()[bot.id]?.sessionId ?? (await backend.botChatSession(bot));
      const raw = await backend.chat(bot).messages(sid);
      const { history, turns } = loadTurns(raw, chats()[bot.id]?.turns ?? [], bot.id);
      // Merged by id into whatever the chat shows now: nothing that changed while it was read is lost.
      patchChat(bot.id, (c) => ({ ...c, ...reduceChat(c, { type: "history", turns }, () => nextId("a")).chat, sessionId: sid, loaded: true, error: undefined }));
      const last = history[history.length - 1];
      if (last) { setPreview((p) => ({ ...p, [bot.id]: previewOf(last) })); if (last.at) touch(bot.id, last.at); }
    } catch {}
  }, [backend, patchChat]);
  const ownDone = useCallback((bot: Bot, e: Extract<SyncEffect, { type: "done" }>) => {
    if (e.status === "completed") { cheer(bot.id); if (active.current === bot.id && appActive.current) doneHaptic(); }
    if (!appActive.current && (e.status === "completed" || e.status === "failed")) void notifyDone(bot, e.status === "completed" ? plain(e.text) || "Reply ready" : `Couldn't finish: ${e.error ?? "the run failed"}`, e.status === "failed");
    if (active.current !== bot.id) setUnread((u) => ({ ...u, [bot.id]: (u[bot.id] ?? 0) + 1 }));
    // A connection kept only for this turn closes now; in the background an idle one pauses.
    setTimeout(() => { closeIfIdle(bot.id); if (!appActive.current) conns.current[bot.id]?.background(true); }, 0);
  }, [cheer, closeIfIdle, conns]);
  const sharedEffect = (bot: Bot, e: SyncEffect) => {
    switch (e.type) {
      case "loadHistory": void syncShared(bot); return;
      case "approval": if (e.approval.kind !== "clarify" && !appActive.current) void notifyApproval(bot, e.turnId, e.approval); return;
      case "settled": dismissApproval?.(bot, e.requestId); return; // answered here or elsewhere
      case "preview": setPreview((p) => ({ ...p, [bot.id]: plain(e.text) })); touch(bot.id); return;
      case "done": {
        if (e.text) setPreview((p) => ({ ...p, [bot.id]: plain(e.text) }));
        touch(bot.id);
        // A connection_lost end is provisional: the next attach's receipt, or history, settles it (never a
        // guess by prompt text, which an older identical prompt would answer).
        if (e.own) ownDone(bot, e);
      }
    }
  };
  const sharedDispatch = (bot: Bot, ev: SyncEvent) => {
    let effects: SyncEffect[] = [];
    patchChat(bot.id, (c) => { const r = reduceChat(c, ev, () => nextId("a")); effects = r.effects; return { ...c, ...r.chat }; });
    for (const e of effects) sharedEffect(bot, e);
  };
  const dispatchRef = useRef(sharedDispatch);
  dispatchRef.current = sharedDispatch;
  /** The bot's Bot Chat connection, opened if needed; null when its chat isn't the shared Bot Chat. */
  const openShared = useCallback(async (bot: Bot): Promise<BotChatHandle | null> => {
    if (!backend?.openBotChat || bot.needsKey) return null;
    if (conns.current[bot.id]?.closed) delete conns.current[bot.id]; // refused: reopening tries once more
    if (conns.current[bot.id]) return conns.current[bot.id];
    let p = opening.current[bot.id];
    if (!p) {
      const opened = backend.openBotChat(bot, { dispatch: (ev) => dispatchRef.current(bot, ev), chat: () => chats()[bot.id] });
      p = opened;
      opening.current[bot.id] = opened;
      opened.then((h) => {
        if (opening.current[bot.id] === opened) delete opening.current[bot.id];
        if (!h) return;
        if (replaced.current) { h.close(); return; } // opened for a backend that has since been replaced
        conns.current[bot.id] = h;
        if (!appActive.current) h.background(true);
        closeIfIdle(bot.id); // left meanwhile, and nothing else needs it
      }, () => { if (opening.current[bot.id] === opened) delete opening.current[bot.id]; });
    }
    const h = await p;
    if (replaced.current) throw new Error("The server settings changed while the chat was connecting; try again.");
    return h ? conns.current[bot.id] ?? null : null;
  }, [backend, conns, opening, replaced, closeIfIdle]);
  /** Turn controls on the shared chat's connection, or the API-server client; the connection is held open meanwhile. */
  const controls = useCallback(async <T,>(bot: Bot, f: (c: Pick<ChatClient, "approve" | "clarify" | "stop" | "steer">) => Promise<T>): Promise<T> => {
    // Sent at once when the client is already known (an open connection, or no shared chat at all).
    if (!backend?.openBotChat || bot.needsKey) return f(backend!.chat(bot));
    holds.current[bot.id] = (holds.current[bot.id] ?? 0) + 1;
    try { const h = await openShared(bot); return await f(h ?? backend.chat(bot)); }
    finally { holds.current[bot.id]--; closeIfIdle(bot.id); }
  }, [backend, openShared, closeIfIdle]);
  const runTurn = useCallback(async (bot: Bot, aid: string) => {
    if (!backend) return;
    const turnOf = () => chats()[bot.id]?.turns.find((t): t is AssistantTurn => t.id === aid && t.role === "assistant");
    const text = turnOf()?.prompt ?? "";
    const input = buildInput(text, turnOf()?.attachments);
    const startedAt = Date.now();
    patchTurn(bot.id, aid, (t) => ({ ...t, startedAt: t.startedAt ?? startedAt }));
    patchChat(bot.id, (c) => ({ ...c, busy: true, error: undefined }));
    const finish = (a: Extract<TurnAction, { type: "done" }>, acc: string) => {
      patchChat(bot.id, (c) => ({ ...c, busy: false }));
      if (a.status === "completed") { cheer(bot.id); if (active.current === bot.id && appActive.current) doneHaptic(); }
      if (!appActive.current && (a.status === "completed" || a.status === "failed")) void notifyDone(bot, a.status === "completed" ? plain(acc) || "Reply ready" : `Couldn't finish: ${a.error ?? "the run failed"}`, a.status === "failed");
      if (acc) setPreview((p) => ({ ...p, [bot.id]: plain(acc) }));
      touch(bot.id);
      if (active.current !== bot.id) setUnread((u) => ({ ...u, [bot.id]: (u[bot.id] ?? 0) + 1 }));
      if (a.status === "queued") void awaitQueuedReply(bot, aid);
    };
    const fail = (e: any) => { patchTurn(bot.id, aid, (t) => reduce(t, { type: "done", status: "failed", error: String(e?.message ?? e), ...(e?.code ? { code: String(e.code) } : {}) })); patchChat(bot.id, (c) => ({ ...c, busy: false })); };
    // The shared Bot Chat: the turn goes over the chat's connection, and the reducer takes it from here.
    let shared: BotChatHandle | null;
    holds.current[bot.id] = (holds.current[bot.id] ?? 0) + 1;
    try { shared = await openShared(bot); } catch (e) { fail(e); return; } finally { holds.current[bot.id]--; }
    if (shared) { shared.send(aid, input, turnOf()?.key ?? newRunKey()); return; }
    const attempt = async (retried: boolean) => {
      const sid = (!retried && chats()[bot.id]?.sessionId) || (await backend.botChatSession(bot));
      patchChat(bot.id, (c) => ({ ...c, sessionId: sid }));
      let acc = ""; let ended = false;
      let queue: TurnAction[] = []; let scheduled = false;
      const flush = () => { scheduled = false; if (!queue.length) return; const q = queue; queue = []; patchChat(bot.id, (c) => ({ ...c, turns: applyStream(c.turns, aid, q, () => nextId("a")) })); };
      aborts.current[bot.id] = backend.chat(bot).streamTurn(sid, input, (a) => {
        if (ended) return;
        if (a.type === "approval" && a.approval.kind !== "clarify" && !appActive.current) void notifyApproval(bot, aid, a.approval);
        // Answered here or on another surface: a leftover "needs your OK" notification would only fail when tapped.
        if (a.type === "settled") dismissApproval?.(bot, a.requestId);
        if (a.type === "delta") acc += a.text;
        if (a.type === "final" && a.text) acc = a.text;
        if (a.type === "done") {
          ended = true;
          const retry = !retried && a.status === "failed" ? retryReason(a.code) : null;
          if (retry) { queue = []; patchTurn(bot.id, aid, (t) => ({ ...initialTurn(aid), at: t.at, startedAt: t.startedAt ?? startedAt, prompt: t.prompt, attachments: t.attachments, key: newRunKey() })); void Promise.resolve(retry === "bot_chat" ? backend.abandonBotChat?.(bot) : backend.forgetSession?.(bot)).then(() => attempt(true)).catch(fail); return; }
          if (a.status === "failed" && (a.code === "connection_lost" || a.code === "run_unknown")) { flush(); void recoverFromHistory(bot, sid, text).then((reply) => { if (reply) { const done = { type: "done", status: "completed" } as const; patchTurn(bot.id, aid, (t) => reduce({ ...t, text: reply }, done)); finish(done, reply); } else { queue.push(a); flush(); finish(a, acc); } }); return; }
          queue.push(a); flush(); finish(a, acc); return;
        }
        queue.push(a);
        if (!scheduled) { scheduled = true; raf(flush); }
      }, { key: turnOf()?.key });
    };
    try { await attempt(false); } catch (e: any) { fail(e); }
  }, [backend, patchChat, patchTurn, cheer, openShared]);
  const send = useCallback(async (bot: Bot, text: string, images: { uri: string; dataUrl: string }[] = [], files: { name: string; text: string }[] = []) => {
    if (!backend) return;
    const aid = nextId("a"); const at = Date.now();
    const pics = images.length ? { images: images.map((i) => i.uri) } : {};
    const attachments = images.length ? { attachments: images.map((i) => i.dataUrl) } : {};
    const prompt = files.length ? withFiles(text, files) : text;
    const docs = files.length ? { files: files.map((f) => f.name), raw: prompt } : {};
    patchChat(bot.id, (c) => ({ ...c, turns: [...c.turns, { id: nextId("u"), role: "user", text, at, ...pics, ...docs }, { ...initialTurn(aid), at, prompt, key: newRunKey(), ...attachments }] }));
    setPreview((p) => ({ ...p, [bot.id]: `You: ${plain(text) || (files.length ? `📎 ${files[0].name}` : "📷 Photo")}` }));
    touch(bot.id);
    await runTurn(bot, aid);
  }, [backend, patchChat, runTurn]);
  const retry = useCallback(async (bot: Bot, turnId: string) => {
    const t = chats()[bot.id]?.turns.find((x): x is AssistantTurn => x.id === turnId && x.role === "assistant");
    if ((!t?.prompt && !t?.attachments?.length) || t.status === "streaming" || t.status === "unknown" || t.errorCode === "unknown_execution" || chats()[bot.id]?.busy) return;
    patchTurn(bot.id, turnId, (x) => ({ ...initialTurn(turnId), at: x.at, prompt: x.prompt, attachments: x.attachments, key: retryReusesKey(x) && x.key ? x.key : newRunKey() }));
    await runTurn(bot, turnId);
  }, [patchTurn, runTurn]);
  const syncChat = useCallback(async (bot: Bot) => {
    const pending = opening.current[bot.id] as Promise<BotChatHandle | null> | undefined;
    const shared = conns.current[bot.id] ?? (pending ? await pending.catch(() => null) : null);
    return shared ? syncShared(bot) : syncChatState({ backend, bot, chats, patchChat, setPreview, touch });
  }, [backend, patchChat, syncShared, conns, opening]);
  useEffect(() => {
    const sub = AppState.addEventListener?.("change", (st) => {
      const was = appActive.current; appActive.current = st === "active";
      if (st !== "active") { flushDrafts(); Object.values(aborts.current).forEach((h) => h?.quiet?.(true)); Object.values(conns.current).forEach((h) => h.background(true)); return; }
      if (was) return;
      Object.values(aborts.current).forEach((h) => { h?.quiet?.(false); h?.nudge?.(); });
      // Foreground: a Bot Chat connection re-attaches and replays what it missed (or reloads history).
      Object.values(conns.current).forEach((h) => h.background(false));
      const id = active.current; const bot = id ? bots.find((b) => b.id === id) : undefined;
      if (bot && !conns.current[bot.id]) void syncChat(bot);
    });
    return () => sub?.remove();
  }, [bots, syncChat, conns]);
  const awaitQueuedReply = useCallback((bot: Bot, aid: string) => waitForQueuedReply({ backend, bot, aid, chats, patchTurn, setPreview, cheer }), [backend, patchTurn, cheer]);
  const stop = useCallback(async (bot: Bot) => {
    const running = chats()[bot.id]?.turns.slice().reverse().find((t): t is AssistantTurn => t.role === "assistant" && t.status === "streaming" && !t.note);
    if (!running) return;
    try {
      if (!running.runId || !backend) throw new Error("No run identity is available yet");
      await controls(bot, (c) => c.stop(running.runId!));
      // Acknowledgement means stopping, not cancelled. Keep observing the server's final status.
      patchChat(bot.id, (x) => ({ ...x, error: undefined }));
      patchTurn(bot.id, running.id, (t) => ({ ...t, controlError: undefined }));
    } catch (e) {
      const error = `Stop not confirmed: ${e instanceof Error ? e.message : String(e)}. Hermes may still be working; try Stop again.`;
      patchChat(bot.id, (x) => ({ ...x, error }));
      patchTurn(bot.id, running.id, (t) => ({ ...t, controlError: error }));
    }
  }, [backend, patchChat, patchTurn, controls]);
  const steer = useCallback(async (bot: Bot, text: string) => {
    const running = runningTurn(chats()[bot.id]?.turns ?? []);
    if (!backend || !running || !canSteer(running)) throw new Error("This reply can't take additions. Send it as a new message.");
    await controls(bot, (c) => c.steer(running.runId!, text));
    patchTurn(bot.id, running.id, (t) => (t.role === "assistant" ? { ...t, steers: [...(t.steers ?? []), text] } : t));
  }, [backend, patchTurn, controls]);
  const approve = useCallback(async (bot: Bot, turnId: string, choice: string, requestId?: string) => {
    // A notification knows the reply's first turn id; the card may sit on a later segment, so fall
    // back to the turn whose pending prompt matches the notification's request id.
    const turns = chats()[bot.id]?.turns ?? [];
    const isA = (x: Turn): x is AssistantTurn => x.role === "assistant";
    const t = turns.find((x): x is AssistantTurn => isA(x) && x.id === turnId && (!requestId || x.approval?.requestId === requestId))
      ?? (requestId ? turns.find((x): x is AssistantTurn => isA(x) && x.approval?.requestId === requestId) : undefined);
    if (t) turnId = t.id;
    if (!backend || !t?.approval?.runId) throw new Error("This approval can't be answered from the phone yet.");
    const submitted = t.approval;
    if (submitted.kind !== "clarify") {
      const offered = offeredChoices(submitted);
      if (!offered.includes(choice as ApprovalChoice)) {
        // Hermes refuses an unlisted choice (400 invalid_params), so don't send it at all.
        throw new Error(`This request can only be answered with ${offered.map((c) => CHOICE_LABELS[c]).join(" or ")}.`);
      }
    }
    await controls(bot, async (client) => {
      if (submitted.kind !== "clarify") return client.approve(submitted.runId!, submitted.requestId, submitted.generation, choice as ApprovalChoice);
      if (!client.clarify) throw new Error("This server can't accept clarification answers from the phone yet.");
      return client.clarify(submitted.runId!, submitted.requestId, submitted.generation, choice);
    });
    dismissApproval?.(bot, submitted.requestId);
    patchTurn(bot.id, turnId, (x) => x.approval && x.approval.runId === submitted.runId
      && x.approval.requestId === submitted.requestId
      && x.approval.generation === submitted.generation
      && x.approval.kind === submitted.kind ? { ...x, approval: undefined } : x);
  }, [backend, patchTurn, controls]);
  const newChat = useCallback(async (bot: Bot) => { if (!backend?.newBotChat) throw new Error("Starting a new chat isn't available here."); if (chats()[bot.id]?.busy) throw new Error("Wait for this reply to finish, or /stop it first."); await backend.newBotChat(bot);
    await loadChat(bot, true); }, [backend, loadChat]);
  const runCommand = useCallback(async (bot: Bot, command: string, profileWide: boolean) => { if (!backend?.runCommand) throw new CommandError({ kind: "no_bridge" }); const sid = chats()[bot.id]?.sessionId ?? (await backend.botChatSession(bot)); return backend.runCommand(bot, sid, command, profileWide); }, [backend]);
  const commandReply = useCallback((bot: Bot, typed: string, answer: string) => { const at = Date.now(); patchChat(bot.id, (c) => ({ ...c, turns: [...c.turns, { id: nextId("u"), role: "user", text: typed, at, local: true }, { ...initialTurn(nextId("a")), text: answer, status: "completed", at, local: true }] })); touch(bot.id, at); }, [patchChat]);
  const value = useMemo<Ctx>(() => ({ ready, demo, config, backend, bots, botsLoaded, botsError, reloadBots, loadChat, newChat, runCommand, commandReply, send, steer, retry, syncChat, setDraft, stop, approve, primaryId: primary, setPrimary, setActive: (id) => { active.current = id; if (id) setUnread((u) => ({ ...u, [id]: 0 })); Object.keys(conns.current).forEach(closeIfIdle); const b = id ? bots.find((x) => x.id === id) : undefined; if (b) void openShared(b).catch(() => {}); }, react: (id, emoji) => { setReactions((r) => { const n = { ...r }; if (emoji) n[id] = emoji; else delete n[id]; return n; }); if (emoji) { const owner = Object.entries(chats()).find(([, c]) => c.turns.some((t) => t.id === id)); if (owner) cheer(owner[0]); } }, save: async (c) => { await saveConfig(c); await Store.deleteItem(DEMO_KEY); setConfig(c); setDemoState(BUILD_DEMO); }, setDemo: async (on) => { on ? await Store.setItem(DEMO_KEY, "1") : await Store.deleteItem(DEMO_KEY); setDemoState(on || BUILD_DEMO); } }), [ready, demo, config, backend, bots, botsLoaded, botsError, reloadBots, loadChat, newChat, runCommand, commandReply, send, steer, retry, syncChat, stop, approve, cheer, primary, setPrimary, openShared, closeIfIdle, conns]);
  return <AppCtx.Provider value={value}>{children}</AppCtx.Provider>;
}
export { parseMessages } from "./chat-model";
