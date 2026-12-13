# Shared conversation: Android brief

Status: **implemented on `feat/shared-conversation`, fixture-tested only.** The canonical PRD (design, gateway contract with source references, security boundary, go-live steps) lives in the bridge repository at `docs/prd/shared-conversation.md`.

## What changes for the user

Each bot's chat on the phone is the bot's **Bot Chat**, the same conversation Hermes Desktop and the Webapp show. A message sent from the phone appears in Desktop's Bot Chat. While the chat is open on the phone, turns sent from Desktop, the Webapp or the CLI appear live, labelled "Continued on Desktop" (or wherever they came from): the prompt, the streaming reply, tool progress, approvals and clarifications, and the final reply or error. An approval raised by a Desktop turn can be answered on the phone; answering it on any surface clears it everywhere.

## How

- `src/gateway-chat.ts`: `GatewayChatClient`, a `ChatClient` that speaks Hermes's gateway protocol (`hermes-gateway-v1`) through the bridge's relay (`/v1/profiles/<p>/bot-chat/socket`, bridge key, WebSocket). A turn is `session.resume` + `prompt.submit` on the Bot Chat. Events map onto the existing `TurnAction`s (`gatewayActions`). `runId` is the Hermes admission id. Approvals use `approval.respond` / `clarify.respond` with the prompt's `prompt_id` and `execution_generation`, so the existing approval cards and choice narrowing are reused. Stop is `session.interrupt` (holding the queue where Hermes supports it), steer is `session.steer`. A dropped socket reconnects with `session.events.since`, restores open prompts from the snapshot, reads the admission receipt and never resubmits.
- `src/live-backend.ts`: picks the shared chat per profile when the bridge offers it (`GET /v1/profiles/<p>/bot-chat`), otherwise keeps the API-server chat (older bridge, or `shared_chat` off). A missing Bot Chat or an unreachable gateway is an error, never a silent fork into a phone session. In shared mode `/new` is unavailable and the Bot Chat can't be renamed or archived from the phone.
- History for the chat comes from the bridge (`/bot-chat/messages`, the Bot Chat's transcript). Rows carry their transcript id, used as the turn id (`h<id>`), so reloads map to the same turns.
- `src/bot-chat-mirror.ts`: the live mirror. While a bot's chat screen is open and the app is in the foreground (`setActive`), one relay socket stays attached. It recognises another surface's turn by the gateway's pending admission rows (`session.info`), the same mechanism the classic CLI uses for "continued on Desktop", and skips the phone's own turns (their submission id is marked before sending). It joins a turn already running at attach (replay ring plus open prompts). It pauses in the background and catches up on return or after a drop (`session.events.since` then `session.resume`, deduplicated by sequence and admission id), or asks for a history reload when the gap can't be replayed. Citations are in the canonical PRD.
- `src/mirror-turns.ts`: puts mirrored turns in the chat list (user bubble with `via`, reply keyed `m-<admission>`) and merges reloaded history: finished mirrored turns give way to history, a still-running one is kept after it without repeating its prompt.

## Existing phone sessions

The api_server sessions the phone created before (`<name> · Hermes Mobile`) stay on the server, read-only from the phone under *Topics & sessions*. Nothing is merged or deleted.

## Limits

Text only (images and files are refused with a message). Mirroring runs only while the chat is open and the app is in the foreground; a closed app catches up from the replay or from history when reopened. A turn joined after more than 400 frames shows its progress from the attach onward. The phone doesn't create a missing Bot Chat. See the canonical PRD for the full list.

## Tests

`test/poc-shared-chat.test.mjs` (client against fake sockets), `test/poc-shared-chat-backend.test.mjs` (mode selection), `test/poc-shared-chat-mirror.test.mjs` (the mirror against a fake gateway that emits another surface's turns: live turn, approvals answered on the mirror socket, own turns never mirrored, late pending row, automation and hidden turns, joining a running turn, reconnect replay, unreplayable gap, background pause and resume), `test/poc-mirror-turns.test.mjs` (chat-list merge and history ids), `test/poc-shared-chat-bridge.test.mjs` (the real bridge relay and its fake gateway, including a Desktop turn mirrored live and its approval answered from the phone; skipped unless `HERMES_BRIDGE_SRC` points at a bridge with `relay.py`). Fixture tests only; device and live verification pending.
