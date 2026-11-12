# Ferret: Badger (the agents strip) — design

Requested by Michał on 2026-11-10. Status: **awaiting Michał's approval**.

## 1. Problem

Michał runs several Claude Code chats at once in VS Code. One is reviewing, another is proposing changes, a third is brainstorming. Each of them spawns subagents of its own: `/code-review` fans out seven reviewers, a plan spawns a builder check, an Explore agent searches the repo. Today the only view of that is each chat's own scrollback, so he cannot tell at a glance which chat is working, which is waiting on him, or what the seven reviewers are each doing and what they came back with.

He looked at **herdr** (herdr.dev), a terminal workspace that owns agents' terminals and marks every pane working / blocked / idle. He does not want Ferret to become that. The chats stay in VS Code. He wants Ferret to be the **desk that watches the herd**: one place that shows every live agent and subagent, what it is doing, who is stuck, and what finished agents produced, linked to the reviews and proposals those agents sent to Ferret.

**Seeing is enough for v1.** No stop, re-run, or send-a-message from Ferret.

## 2. Boundary

- Ferret does **not** launch, own or talk to the agents' terminals. It observes.
- The source of truth is **Claude Code hooks**, not the model reporting itself. The chat cannot forget to report, and every session on the machine is covered, not only the ones that loaded a Ferret skill.
- **herdr is inspiration only.** No herdr code, documentation text, hook configuration or UI assets are copied into Ferret. Ideas and edge cases learned from it are restated as our own rules and implemented from scratch. (Its licensing is also unclear: its README says Apache-2.0, its Nix packaging says AGPL-3.0-or-later.)
- herdr is **not** integrated in v1. Its `hc` CLI/socket could become a second event source later; the store below is shaped so that is an add-on, not a rewrite.

## 3. How Ferret learns what the agents do

Claude Code supports hooks of `type: "http"`: on each event it POSTs the event JSON to a URL and continues when the response arrives. A hook that fails to connect or times out does not block Claude (default `onFailure`). Ferret therefore needs **no script on disk**: setup writes a few entries into `~/.claude/settings.json` pointing at `http://127.0.0.1:<port>/api/hooks`.

Events subscribed and what Ferret takes from each:

| Event | Matcher | Used for |
|---|---|---|
| `SessionStart` | `^(startup\|resume\|clear\|compact)$` | create/refresh the session row: `session_id`, `cwd`, `session_title`, `source` (see "Session identity" below) |
| `SessionEnd` | — | session → `ended` |
| `UserPromptSubmit` | — | session → `working`, activity "thinking", title from `session_title` |
| `PreToolUse` | — (all tools) | activity = tool summary (see §5); for `Agent` also records `description`, `prompt`, `subagent_type`, `tool_use_id` as a **pending child**; for `AskUserQuestion` → `waiting` (kind `question`) |
| `PostToolUse` | — (all tools) | clears `waiting`; for `Agent` joins the pending child to its `agentId` from `tool_response` (child `done` with `content` when foreground) |
| `PostToolUseFailure` | — (all tools) | clears `waiting`; for `Agent` child → `failed`, `error` |
| `SubagentStart` | — | child `agent_id`/`agent_type` → `running` |
| `SubagentStop` | — | child → `done`, result = `last_assistant_message` |
| `PermissionRequest` | — | `waiting` (kind `permission`), activity "permission: <tool summary>" |
| `Notification` | `permission_prompt\|elicitation_dialog\|agent_needs_input\|idle_prompt` | first three → `waiting` (kind `permission` / `input` / `input`); `idle_prompt` → `idle` (recovery only, see below) |
| `Stop` | — | session → `idle` (or stays `working` while children run, see below), `lastMessage` = `last_assistant_message` |

**What the colours mean (Michał's call).** `waiting` (violet pulse) means **blocked on Michał**: a permission prompt, a question (`AskUserQuestion` / elicitation), or a subagent needing input. `waiting` carries a `kind` (`permission | question | input`) shown in the row. A chat that simply finished its turn is `idle` (grey) with its last message, no matter how long it sits. `waiting` is cleared by the next event of the same session or child that shows progress (`PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `UserPromptSubmit`, `SubagentStop`, `Stop`). A child in `waiting` also makes its parent session show `waiting` on the rail, until that child's next event.

**State rules learned from herdr's history** (inspiration only, restated as our own; see §2). herdr used Claude Code hooks for status, then dropped them after a series of stale-state bugs. Each rule below closes one of those gaps:

1. **No "permission answered" event exists.** Answering or denying a prompt sends nothing. Any later event of that session/child clears `waiting` (above). A denied permission followed by Claude stopping is cleared by `Stop`.
2. **No interrupt event exists.** Pressing Esc mid-turn sends no `Stop`, so a session can stay `working` forever. Recovery: `Notification(idle_prompt)` sets a `working`/`waiting` session to `idle`. Belt and braces: a session `working` with no events for 60 s gets the tail of its `transcript_path` read once; if the last entry is Claude Code's interrupt marker (the exact text is confirmed in the Task 1 spike), it becomes `idle`.
3. **Events carrying `agent_id` never change the session's own status.** A late `SubagentStop` or a subagent's `PostToolUse` must not revive an idle session or idle a working one. They only update their child. The one exception is the waiting roll-up above.
4. **`Stop` while children are still running keeps the session `working`** ("waiting for N agents"). It turns `idle` when the last running child stops. Background Bash commands do not count.
5. **`SessionStart` does not reset status.** `compact` fires mid-turn; it keeps status and children. `clear` and `resume` give a new `session_id` in the same window: the new row starts, and the previous row of the same registry pid is `ended`. `SessionStart` carrying `agent_id` is ignored. The matcher excludes other sources (some third-party tools read `~/.claude/settings.json` and fire their own).
6. **Out-of-order delivery.** Hook POSTs from parallel tool calls can arrive reordered. Every event is stamped on arrival; a status change older than the row's last status change is ignored (activity text may still update).
7. **Foreign payloads are dropped.** Other tools read Claude Code's user settings and fire its hooks (Cursor, for one). The normaliser drops payloads containing `cursor_version` and anything without `session_id` + `hook_event_name`.
8. **"Done" is not stored.** A session that finished a turn you haven't looked at yet shows a ✓ on its dot (`unseen`), cleared when you open its row in the drawer or by its next `UserPromptSubmit`. A session that was idle when Ferret first saw it is not "done". Sort order: waiting > done (unseen idle) > working > idle.

**Resumed sessions.** An event for a session already `ended` revives it (status from the event, `endedAt` cleared).

**Nested spawns.** A subagent that spawns its own subagents adds them to the same session's flat child list; nesting deeper than one level is not drawn in v1.

Every payload carries `session_id`, `cwd`, `hook_event_name`, and — when the hook fired inside a subagent — `agent_id` and `agent_type`. An event with `agent_id` updates that **child**, not the session; this is how "what each reviewer is doing right now" works live.

**Joining children.** `SubagentStart` has no description, `PreToolUse(Agent)` has no `agent_id`. Ferret joins them: on `SubagentStart` it takes the oldest pending `PreToolUse(Agent)` of the same session whose `subagent_type` matches `agent_type` (or any, when none matches); `PostToolUse(Agent)` confirms or corrects the join by `tool_use_id` → `agentId`. Parallel spawns of the same type can be mis-paired for the seconds between `SubagentStart` and `PostToolUse`; the description is right once the join is confirmed. A child with no matching `PreToolUse` (an internal agent such as a prompt suggestion, `agent_type` empty) is **not shown**.

**Verify first (Task 1 spike).** The docs do not state that a hook fired inside a subagent carries the *parent's* `session_id`. The first task installs the hook, runs one `Agent` call, and reads the real payloads. If the parent id is missing, the fallback is `agent_transcript_path` (it lives under the parent's session folder) — the store's input is the normalised event, so only the normaliser changes.

**Liveness without `SessionEnd`.** A killed window never sends `SessionEnd`. Ferret already reads the `~/.claude/sessions` registry (`listLiveSessions`: name, cwd, pid-checked). Every 10 s it reconciles. Process death wins over any hook state: a session whose registry pid is gone → `ended` immediately. Only sessions that never appeared in the registry (headless runs) use the fallback: no event for 5 min → `ended`.

**Sessions started before the hooks.** Hooks load at session start, so chats open before setup send nothing. A registry session with no hook events is shown as `unknown` (hollow dot, "started before Ferret's hooks — restart this chat to track it"), never as idle. The registry also supplies the human name ("workflowbuilder-47") joined by `sessionId`; sessions seen only via hooks fall back to `session_title`, then the cwd's basename.

**Ferret's own Claude runs (Michał's call).** The user-level hooks also fire for the headless runs Ferret starts (`buildClaudeArgs` uses `--setting-sources user`):
- **Review jobs are shown**, labelled "Ferret review" and linked to their job card. `buildClaudeArgs` gains `--session-id <uuid>` for job runs; the uuid is stored on the `Job`, and `GET /api/agents` joins it (`jobs: {id, label}[]` on the view). A Ferret review fanning out seven reviewers is exactly the case Badger is for.
- **Courier runs are hidden.** Events whose `cwd` is inside Ferret's sandbox dir (`deliver.ts`'s `sandboxDir`) are dropped by the normaliser before they reach the store.

## 4. Store

`AgentStore` (`src/server/agent-store.ts`), in memory, snapshot to `~/.review-app/agents.json` debounced (2 s, temp + rename like the other stores). On load, sessions ended more than 24 h ago are pruned. Emits `change` events (`{ type: "agents-changed" }`) onto the existing SSE relay.

```ts
interface AgentSession {
  sessionId: string;
  name: string;            // registry name | session_title | basename(cwd)
  cwd: string;
  status: "working" | "waiting" | "idle" | "unknown" | "ended";
  waitingOn?: "permission" | "question" | "input";
  unseen?: boolean;        // finished a turn since Michał last opened this row (rule 8)
  pid?: number;            // from the registry, for clear/resume and liveness
  activity?: string;       // "Edit src/server/api.ts", "thinking", "permission: Bash npm test"
  lastMessage?: string;    // Stop.last_assistant_message, first 300 chars
  startedAt: string; lastEventAt: string; endedAt?: string;
  children: AgentChild[];
}
interface AgentChild {
  agentId?: string;        // set on SubagentStart / PostToolUse join
  toolUseId?: string;      // from PreToolUse(Agent)
  agentType: string;       // "Explore", "general-purpose", "fork", …
  description: string;     // Agent tool description ("review: correctness")
  prompt?: string;         // first 500 chars
  status: "running" | "waiting" | "done" | "failed";
  activity?: string;       // live, from events carrying agent_id
  result?: string;         // last_assistant_message / content, first 500 chars
  error?: string;
  startedAt: string; endedAt?: string;
}
```

**Finished children stay** under their session (greyed, with `result`) until the session is pruned. Ended sessions stay for the day under a collapsed "Ended" group. Michał's call.

Links to Ferret objects are **not stored**: reviews and proposals already carry `sessionId` (`submit_review` / `propose_changes`); the view joins them at read time (`GET /api/agents` returns, per session, the ids and titles of its reviews and proposals).

Caps: 200 sessions, 100 children per session, strings truncated as noted above. Hook `tool_input` for `Write` can be large: `/api/hooks` is mounted with its own JSON parser (limit 2 MB) **before** the API router's 1 MB `express.json`; an oversized body is answered `200 {}` and ignored.

## 5. Activity summary

One line per tool, built server-side: `Edit <relative file>`, `Write <file>`, `Read <file>`, `Bash <first 60 chars of command>`, `Agent <description>`, `Grep <pattern>`, `WebFetch <host>`, MCP tools as `<server>: <tool>`, anything else as the tool name. Paths relative to the session's `cwd`.

## 6. API

- `POST /api/hooks` — accepts any Claude Code hook payload. **Always answers `200 {}` immediately**, before processing, so Claude never waits on Ferret. Unknown events and unparsable bodies are ignored. Loopback only (existing `hostGuard`). No auth, like the rest of the local API: anything on the machine can post fake events; accepted.
- `GET /api/agents` → `{ sessions: AgentSessionView[] }`, live first (waiting, done, working, idle, unknown — rule 8), ended last; each with `reviews: {id, title}[]`, `proposals: {id, title}[]`, `jobs: {id, label}[]`.
- `POST /api/agents/:sessionId/seen` — clears `unseen` (the drawer calls it when a row is opened).
- `DELETE /api/agents/ended` — clears ended sessions (the drawer's "Clear ended").
- SSE: `agents-changed` on the existing `/api/events`; the UI refetches (debounced 250 ms), same pattern as proposals.

## 7. Setup

`installHooks(claudeHome, url)` in `src/cli/setup.ts`, run by `review-app setup` and the tray's **Update Claude**:

- Reads `settings.json` from `claudeHome()` (honours `CLAUDE_CONFIG_DIR`; creates `{}` when absent). If it is not valid JSON, or `hooks` is not an object of arrays, it is **not touched**; the message prints the snippet to paste.
- Ferret's hooks are recognised by URL: `http://127.0.0.1:<any port>/api/hooks` with any query. Setup removes **only those hook items** from inside each matcher group, drops a group only when it is left empty, and keeps every other hook (the user's own, or other tools') untouched. Then it adds the entries from §3, each `{ type: "http", url: "http://127.0.0.1:<port>/api/hooks?v=1", timeout: 2 }`. Idempotent: no write when nothing changes.
- The `v=1` query is the **hooks version**. The server records the highest `v` it receives; a lower or missing one makes the connection check report "outdated" so the header offers Update Claude. Bump it whenever §3's list changes.
- Before the rename, re-parses the temp file and compares it with the intended object; on mismatch it aborts and leaves the original. Writes temp + rename. The message tells the user to **restart their chats** (hooks load at session start) and that hooks only run in folders where the Claude Code trust dialog was accepted.

The port is fixed at 4477 unless the user changed it; setup uses the running server's port. Hook install rides on the existing `ClaudeIntegration.connect()` path (header button, tray, `review-app setup`), and the connection check treats missing hooks or hooks on another port as "not connected", so the header offers **Update Claude**.

## 8. UI — the strip

Named **Badger** in the UI (my call; rename freely).

- **Rail (collapsed, default):** a 32 px column on the left edge of the window, before the review/proposal panes. One dot per live session, top to bottom in the order of §6: violet pulse = blocked on you (§3), green = working, grey = finished its turn / idle, grey with ✓ = finished and not yet looked at, hollow = unknown (started before the hooks). Ferret review jobs show a small "F" badge. A dot with running children shows their count. Hover shows name + activity. Ended sessions are not in the rail.
- **Drawer (open):** 320 px, slides out from the rail and **pushes** the content right (the panes already fill the remaining width). Toggle: click the rail, key `g`; `Esc` closes it only while it is open (otherwise `Esc` keeps its existing meaning). State in `localStorage["ferret.agentsPanel.open"]`.
- **Tree:** session row — dot, name, repo basename, activity, "2 min ago"; `lastMessage` in one dimmed line when idle. Chips: `review r_…` / `proposal p_…` that switch mode and select that item. Children indented: status dot, description, type, duration, live activity while running; when done, greyed with the result in a collapsible line. Ended group at the bottom, collapsed, with "Clear ended".
- **Empty state:** "No hook events yet. Click Update Claude in the tray, then restart your chats." — the signal that setup is missing.
- **Waiting pulse** shows on the rail dot even when the drawer is closed; that is the whole point of the rail.
- Desktop: a session turning `waiting` does **not** raise a notification in v1 (Claude Code already notifies); the rail is enough.

## 9. Known risks

- **Hook payload shape drift.** Field names come from the docs read on 2026-11-10; the Task 1 spike confirms them and the normaliser isolates the rest of the code from changes.
- **Older Claude Code without `http` hooks.** Setup cannot detect support; the empty state tells the user. A `command`-type fallback (`curl`) is out of scope.
- **Event volume and latency.** Two POSTs per tool call across all sessions, and `PreToolUse` is synchronous for Claude. The route answers before any processing, the hook timeout is 2 s, and failures are ignored, so a slow or closed Ferret costs Claude at most 2 s once per call (connection refused is instant). Processing is in memory and the snapshot is debounced.
- **Windows paths.** `cwd` and `transcript_path` can arrive with a different drive-letter case or in 8.3 short form (`MICHAM~1`), and user folders contain non-ASCII characters (`MichałMiszczuk`). Every path comparison (sandbox filter, repo joins, registry joins) goes through one normaliser: `path.resolve`, lower-cased on win32, short names expanded with `fs.realpathSync.native` when the path exists.
- **The hook-based approach has known blind spots** (no interrupt, no permission-answered event). §3 rules 1–2 are recoveries, not guarantees; a row can be briefly wrong after Esc.
- **Trust dialog.** Hooks are held back in untrusted folders; nothing Ferret can do beyond saying so.

## 10. Out of scope for v1

Acting on agents (stop, re-run, message); herdr/`hc` integration; showing terminals; agent teams (`TeammateIdle` etc.) beyond whatever arrives as a child; desktop notifications for waiting agents; per-tool timelines or token/cost figures.

## 11. Verification (POC, no tests unless asked; suite stays green)

- Task 1 spike: install hooks, run one chat with an `Agent` call, a permission prompt, an `AskUserQuestion`, an Esc interrupt and a `/clear`; dump raw payloads to the scratchpad. Confirm: `session_id` inside subagents, the `Agent` `tool_response.agentId` shape, the transcript's interrupt marker text, `SessionStart(clear)` payload, and which `cwd` form Windows sends.
- **Spike results (2026-11-10, Claude Code 2.1.302, `scripts/spike-hooks.ts`, headless run with one `Agent` call):**
  - (a) Events fired inside a subagent carry the **parent's** `session_id` plus `agent_id` / `agent_type`. No fallback needed.
  - (b) `PostToolUse(Agent).tool_response` has `agentId`, `description`, `prompt`, `status`. Subagents may launch **async**: `status: "async_launched"` arrives *before* `SubagentStart`, and the child then runs on. So `PostToolUse(Agent)` joins `tool_use_id → agentId` (the reliable join) and marks the child done **only** when `status` is not `async_launched`; otherwise `SubagentStop` finishes it.
  - (c) `--session-id <uuid>` is honoured with `--no-session-persistence`: hooks report that id.
  - (d) `cwd` arrives in long form with an upper-case drive (`C:\Users\MichałMiszczuk\…`); `agent_transcript_path` is `…\projects\<enc>\<session>\subagents\agent-<id>.jsonl`.
  - (e) `SubagentStart.agent_type` equals `tool_input.subagent_type`.
  - **No `SessionStart` fired in a headless (`-p`) run.** Rows are therefore created by the first event of any kind, not only `SessionStart`.
  - `Stop` fired while the async child was still running; when it finished, the session got a new `UserPromptSubmit` (the completion notice) and a second `Stop`. Rule 4 is confirmed.
- `scripts/try-agents.ts`: posts a recorded sequence (session start, 7 `Agent` spawns, subagent events, permission, stop, end) to a running server and prints the resulting tree; prints `ok:` lines like `try-proposal.ts`.
- Manual: two VS Code chats, run `/code-review` in one, watch seven children appear, work, finish and stay greyed with results; kill a window and see the session end within 5 min.
