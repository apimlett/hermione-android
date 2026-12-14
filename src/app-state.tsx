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
import { applyMirror, mergeHistory, staleMirrored } from "./mirror-turns";
import type { MirrorEvent, MirrorHandle } from "./bot-chat-mirror";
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
        // Turns the phone added before history arrived win; mirrored ones merge with it.
        const ownTurns = (c: BotChat) => c.turns.some((t) => !(t.role === "assistant" && t.mirrored) && !(t.role === "user" && t.mirrorOf));
        patchChat(bot.id, (c) => ({ ...c, sessionId, turns: ownTurns(c) ? c.turns : mergeHistory(turns, c.turns), loaded: true, error: undefined }));
        const last = history[history.length - 1];
        if (last) { setPreview((p) => ({ ...p, [bot.id]: previewOf(last) })); if (last.at) touch(bot.id, last.at); }
      } catch (e: any) { if (loadGeneration.current[bot.id] === generation) patchChat(bot.id, (c) => ({ ...c, loaded: true, error: String(e?.message ?? e) })); }
    })();
    chatLoads.current[bot.id] = task;
    void task.finally(() => { if (chatLoads.current[bot.id] === task) delete chatLoads.current[bot.id]; });
    return task;
  }, [backend, patchChat]);
  useEffect(() => { bots.forEach((b) => void loadChat(b)); }, [bots]);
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
      // The mirror asked for a history reload while this turn ran: do it now.
      runPendingResync();
    };
    const runPendingResync = () => { if (resyncAfterTurn.current[bot.id]) { delete resyncAfterTurn.current[bot.id]; setTimeout(() => void resyncChat(bot), 0); } };
    const fail = (e: any) => { patchTurn(bot.id, aid, (t) => reduce(t, { type: "done", status: "failed", error: String(e?.message ?? e) })); patchChat(bot.id, (c) => ({ ...c, busy: false })); runPendingResync(); };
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
  }, [backend, patchChat, patchTurn, cheer]);
  const recoverFromHistory = useCallback(async (bot: Bot, sid: string, prompt: string): Promise<string | undefined> => { if (!backend) return undefined; try { return recoverReply(parseMessages(await backend.chat(bot).messages(sid)), prompt); } catch { return undefined; } }, [backend]);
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
  const syncChat = useCallback((bot: Bot) => syncChatState({ backend, bot, chats, patchChat, setPreview, touch }), [backend, patchChat]);
  const appActive = useRef(true);
  // Live mirror of the open chat (shared Bot Chat only): turns other surfaces send show here as they run.
  const mirrors = useRef<Record<string, MirrorHandle>>({});
  const mirrorWanted = useRef<string | null>(null);
  const resyncAfterTurn = useRef<Record<string, boolean>>({});
  const resyncChat = useCallback(async (bot: Bot, tries = 3): Promise<void> => {
    if (!backend) return;
    if (chats()[bot.id]?.busy) { resyncAfterTurn.current[bot.id] = true; return; } // after the phone's own turn
    try {
      const c = chats()[bot.id];
      const sid = c?.sessionId ?? (await backend.botChatSession(bot));
      const { history, turns } = loadTurns(await backend.chat(bot).messages(sid), c?.turns ?? [], bot.id);
      // The chat changed while history was read (a mirrored turn ended, say): this read may predate it.
      if (chats()[bot.id]?.turns !== c?.turns && !chats()[bot.id]?.busy) {
        if (tries > 1) void resyncChat(bot, tries - 1);
        return;
      }
      patchChat(bot.id, (x) => (x.busy ? x : { ...x, turns: mergeHistory(turns, x.turns) }));
      const last = history[history.length - 1];
      if (last) { setPreview((p) => ({ ...p, [bot.id]: previewOf(last) })); if (last.at) touch(bot.id, last.at); }
    } catch {}
  }, [backend, patchChat]);
  const stopMirrors = useCallback((keep?: string) => {
    for (const [id, h] of Object.entries(mirrors.current)) if (id !== keep) { h.close(); delete mirrors.current[id]; }
  }, []);
  const startMirror = useCallback(async (bot: Bot) => {
    if (!backend?.watchBotChat || bot.needsKey || mirrors.current[bot.id]) return;
    let queue: MirrorEvent[] = []; let scheduled = false;
    const flush = () => {
      scheduled = false; if (!queue.length) return;
      const q = queue; queue = [];
      patchChat(bot.id, (c) => ({ ...c, turns: q.reduce((turns, e) => applyMirror(turns, e, () => nextId("a")), c.turns) }));
    };
    const handle = await backend.watchBotChat(bot, (e) => {
      if (e.type === "refused") {
        // Final: the mirror stopped and won't retry. Say so in the chat; reopening it tries once more.
        flush(); delete mirrors.current[bot.id];
        const at = Date.now();
        patchChat(bot.id, (c) => ({ ...c, turns: [...c.turns, { ...initialTurn(nextId("a")), status: "failed", error: `Live updates stopped: ${e.message}`, errorCode: e.reason, at, local: true }] }));
        return;
      }
      if (e.type === "resync") { flush(); void resyncChat(bot); return; }
      if (e.type === "attached") {
        // A mirrored reply left running when the chat was closed may have finished meanwhile: end it and
        // let history show the stored reply.
        flush();
        if (!staleMirrored(chats()[bot.id]?.turns ?? [], e.running).length) return;
        queue.push(e); flush(); void resyncChat(bot); return;
      }
      if (e.type === "turn") { flush(); queue.push(e); flush(); if (e.text) setPreview((p) => ({ ...p, [bot.id]: plain(e.text) })); touch(bot.id); return; }
      for (const a of e.actions) {
        if (a.type === "approval" && a.approval.kind !== "clarify" && !appActive.current) void notifyApproval(bot, `m-${e.admissionId}`, a.approval);
        if (a.type === "settled") dismissApproval?.(bot, a.requestId);
        if (a.type === "final" && a.text) setPreview((p) => ({ ...p, [bot.id]: plain(a.text) }));
      }
      queue.push(e);
      if (e.actions.some((a) => a.type === "done")) {
        flush(); touch(bot.id);
        // History is the record: re-read it quietly so the mirrored turn takes its stored form.
        setTimeout(() => { const b = bots.find((x) => x.id === bot.id); if (b) void syncChat(b); }, 800);
        return;
      }
      if (!scheduled) { scheduled = true; raf(flush); }
    }).catch(() => null);
    if (!handle) return;
    if (mirrorWanted.current !== bot.id || mirrors.current[bot.id]) { handle.close(); return; } // left meanwhile
    mirrors.current[bot.id] = handle;
    if (!appActive.current) handle.pause();
  }, [backend, patchChat, resyncChat, syncChat, bots]);
  useEffect(() => () => stopMirrors(), [backend, stopMirrors]);
  useEffect(() => {
    const sub = AppState.addEventListener?.("change", (st) => {
      const was = appActive.current; appActive.current = st === "active";
      if (st !== "active") { flushDrafts(); Object.values(aborts.current).forEach((h) => h?.quiet?.(true)); Object.values(mirrors.current).forEach((h) => h.pause()); return; }
      if (was) return;
      Object.values(aborts.current).forEach((h) => { h?.quiet?.(false); h?.nudge?.(); });
      // Foreground: the mirror re-attaches and replays what it missed (or asks for a history reload).
      Object.values(mirrors.current).forEach((h) => h.resume());
      const id = active.current; const bot = id ? bots.find((b) => b.id === id) : undefined;
      if (bot && !mirrors.current[bot.id]) void syncChat(bot); // a mirror catches up itself
    });
    return () => sub?.remove();
  }, [bots, syncChat]);
  const awaitQueuedReply = useCallback((bot: Bot, aid: string) => waitForQueuedReply({ backend, bot, aid, chats, patchTurn, setPreview, cheer }), [backend, patchTurn, cheer]);
  const stop = useCallback(async (bot: Bot) => {
    const running = chats()[bot.id]?.turns.slice().reverse().find((t): t is AssistantTurn => t.role === "assistant" && t.status === "streaming" && !t.note);
    if (!running) return;
    try {
      if (!running.runId || !backend) throw new Error("No run identity is available yet");
      await backend.chat(bot).stop(running.runId);
      // Acknowledgement means stopping, not cancelled. Keep observing the server's final status.
      patchChat(bot.id, (x) => ({ ...x, error: undefined }));
      patchTurn(bot.id, running.id, (t) => ({ ...t, controlError: undefined }));
    } catch (e) {
      const error = `Stop not confirmed: ${e instanceof Error ? e.message : String(e)}. Hermes may still be working; try Stop again.`;
      patchChat(bot.id, (x) => ({ ...x, error }));
      patchTurn(bot.id, running.id, (t) => ({ ...t, controlError: error }));
    }
  }, [backend, patchChat, patchTurn]);
  const steer = useCallback(async (bot: Bot, text: string) => {
    const running = runningTurn(chats()[bot.id]?.turns ?? []);
    if (!backend || !running || !canSteer(running)) throw new Error("This reply can't take additions. Send it as a new message.");
    await backend.chat(bot).steer(running.runId!, text);
    patchTurn(bot.id, running.id, (t) => (t.role === "assistant" ? { ...t, steers: [...(t.steers ?? []), text] } : t));
  }, [backend, patchTurn]);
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
    const client = backend.chat(bot);
    if (submitted.kind === "clarify") {
      if (!client.clarify) throw new Error("This server can't accept clarification answers from the phone yet.");
      await client.clarify(submitted.runId!, submitted.requestId, submitted.generation, choice);
    } else {
      const offered = offeredChoices(submitted);
      if (!offered.includes(choice as ApprovalChoice)) {
        // Hermes refuses an unlisted choice (400 invalid_params), so don't send it at all.
        throw new Error(`This request can only be answered with ${offered.map((c) => CHOICE_LABELS[c]).join(" or ")}.`);
      }
      await client.approve(submitted.runId!, submitted.requestId, submitted.generation, choice as ApprovalChoice);
    }
    dismissApproval?.(bot, submitted.requestId);
    patchTurn(bot.id, turnId, (x) => x.approval && x.approval.runId === submitted.runId
      && x.approval.requestId === submitted.requestId
      && x.approval.generation === submitted.generation
      && x.approval.kind === submitted.kind ? { ...x, approval: undefined } : x);
  }, [backend, patchTurn]);
  const newChat = useCallback(async (bot: Bot) => { if (!backend?.newBotChat) throw new Error("Starting a new chat isn't available here."); if (chats()[bot.id]?.busy) throw new Error("Wait for this reply to finish, or /stop it first."); await backend.newBotChat(bot);
    await loadChat(bot, true); }, [backend, loadChat]);
  const runCommand = useCallback(async (bot: Bot, command: string, profileWide: boolean) => { if (!backend?.runCommand) throw new CommandError({ kind: "no_bridge" }); const sid = chats()[bot.id]?.sessionId ?? (await backend.botChatSession(bot)); return backend.runCommand(bot, sid, command, profileWide); }, [backend]);
  const commandReply = useCallback((bot: Bot, typed: string, answer: string) => { const at = Date.now(); patchChat(bot.id, (c) => ({ ...c, turns: [...c.turns, { id: nextId("u"), role: "user", text: typed, at, local: true }, { ...initialTurn(nextId("a")), text: answer, status: "completed", at, local: true }] })); touch(bot.id, at); }, [patchChat]);
  const value = useMemo<Ctx>(() => ({ ready, demo, config, backend, bots, botsLoaded, botsError, reloadBots, loadChat, newChat, runCommand, commandReply, send, steer, retry, syncChat, setDraft, stop, approve, primaryId: primary, setPrimary, setActive: (id) => { active.current = id; if (id) setUnread((u) => ({ ...u, [id]: 0 })); mirrorWanted.current = id; stopMirrors(id ?? undefined); const b = id ? bots.find((x) => x.id === id) : undefined; if (b) void startMirror(b); }, react: (id, emoji) => { setReactions((r) => { const n = { ...r }; if (emoji) n[id] = emoji; else delete n[id]; return n; }); if (emoji) { const owner = Object.entries(chats()).find(([, c]) => c.turns.some((t) => t.id === id)); if (owner) cheer(owner[0]); } }, save: async (c) => { await saveConfig(c); await Store.deleteItem(DEMO_KEY); setConfig(c); setDemoState(BUILD_DEMO); }, setDemo: async (on) => { on ? await Store.setItem(DEMO_KEY, "1") : await Store.deleteItem(DEMO_KEY); setDemoState(on || BUILD_DEMO); } }), [ready, demo, config, backend, bots, botsLoaded, botsError, reloadBots, loadChat, newChat, runCommand, commandReply, send, steer, retry, syncChat, stop, approve, cheer, primary, setPrimary, startMirror, stopMirrors]);
  return <AppCtx.Provider value={value}>{children}</AppCtx.Provider>;
}
export { parseMessages } from "./chat-model";
