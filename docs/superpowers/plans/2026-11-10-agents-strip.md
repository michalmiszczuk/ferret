# Badger (agents strip) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ferret shows every live Claude Code session and its subagents — working / blocked on Michał / finished — in a slide-out strip, fed by Claude Code `http` hooks.

**Architecture:** Claude Code POSTs hook payloads to `POST /api/hooks`. A pure normaliser turns each payload into a `AgentEvent` (or drops it); an in-memory `AgentStore` applies the spec's state rules, reconciles with the `~/.claude/sessions` registry every 10 s, snapshots to disk and emits `agents-changed` on the existing SSE relay. The UI fetches `GET /api/agents` and renders a rail + drawer to the left of the existing panes. Setup merges Ferret's hook entries into the user's `settings.json`.

**Tech Stack:** TypeScript ESM, Express 4, React 18, existing SSE relay; no new dependencies.

**Spec:** `docs/superpowers/specs/2026-11-10-agents-strip-design.md` (approved by Michał 2026-11-10).

## Global Constraints

- **herdr is inspiration only.** No herdr code, docs text, hook config or UI assets are copied. Implement from the spec.
- **No new tests** (Michał's standing POC rule). Each task is verified by `npm run typecheck`, the existing suite (`npm test`, must stay green: 154 tests), and `ok:` lines printed by `scripts/try-agents.ts`, following `scripts/try-proposal.ts`. Existing tests whose expectations change (e.g. `ClaudeStatus` shape) are updated.
- **Never run `git commit`.** Michał commits by hand. Each task's last step is "suggest a one-line commit message ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`". Don't stage `.claude/settings.json`.
- Work happens on `main` in the existing working tree (Michał's practice on this repo; it has uncommitted proposal-mode work that is not touched by this plan).
- `POST /api/hooks` answers `200 {}` **before** any processing and never does I/O first.
- Hook entry shape: `{ "type": "http", "url": "http://127.0.0.1:<port>/api/hooks?v=1", "timeout": 2 }`. `HOOKS_VERSION = 1`.
- Truncation: `lastMessage` 300 chars, child `prompt` 500, child `result` 500. Caps: 200 sessions, 100 children/session. Hook body limit 2 MB.
- Timings: reconcile every 10 s; headless-session fallback end after 5 min silence; interrupt check after 60 s silence while working; snapshot debounce 2 s; prune ended sessions older than 24 h on load; UI refetch debounce 250 ms.
- Persisted UI keys: `localStorage["ferret.agentsPanel.open"]`. Key `g` toggles the drawer; `Esc` closes it only while open.
- Never send the ClickUp token or any secret to the UI (unchanged rule).

## Review Focus

1. **A hook body that is not what we expect** (empty, array, missing `session_id`, 3 MB `Write` payload, Cursor payload) → ignored, `200 {}`, Ferret keeps running. Pinned in Task 2's try-agents checks.
2. **Esc mid-turn / permission denied** → the row must not stay green or violet forever. Pinned by Task 3 checks for `idle_prompt` recovery and "next event clears waiting".
3. **The user's own hooks in `settings.json`** (same event, same matcher group, or invalid file) → untouched; invalid file never rewritten. Pinned by Task 5 checks on a temp `CLAUDE_CONFIG_DIR`.
4. **Paths in different forms on Windows** (`c:\` vs `C:\`, `MICHAM~1` vs `MichałMiszczuk`) → the same session/repo/sandbox matches. Pinned by Task 2 `samePath` checks.
5. **Ferret closed while chats run** → Claude is never slowed beyond the 2 s timeout; when Ferret restarts, live sessions reappear from the registry as `unknown` until their next event. Pinned by Task 4 reconcile checks.

---

## File Structure

| File | Responsibility |
|---|---|
| `src/shared/agents.ts` (new) | Wire types (`AgentSessionView`, `AgentChildView`), `HOOKS_VERSION`, `HOOK_SUBSCRIPTIONS` (event + matcher list, single source for setup and docs) |
| `src/server/agents/normalize.ts` (new) | `normalizeHookEvent`, `toolSummary`, `normPath`/`samePath` — pure, no I/O |
| `src/server/agents/agent-store.ts` (new) | `AgentStore`: state rules, child joins, reconcile, seen, snapshot, views |
| `src/server/agents/hooks-install.ts` (new) | `installHooks`, `hooksState` — settings.json merge |
| `src/server/agents/routes.ts` (new) | `mountAgentsRoutes(app, deps)`: `/api/hooks`, `/api/agents…` |
| `src/server/claude-runner.ts` | `RunOptions.sessionId` → `--session-id` |
| `src/server/jobs.ts`, `src/shared/api-types.ts` | `Job.sessionId`; `StoreEvent` gains `agents-changed`; `ClaudeStatus` gains hooks fields |
| `src/server/claude.ts` | status/connect include hooks |
| `src/server/index.ts` | build `AgentStore`, mount routes, reconcile timer, SSE |
| `src/server/api.ts` | SSE relay listens to the agent store |
| `src/ui/useAgents.ts` (new), `src/ui/components/AgentsRail.tsx`, `AgentsDrawer.tsx` (new), `src/ui/App.tsx`, `src/ui/api.ts`, `src/ui/styles.css` | the strip |
| `scripts/try-agents.ts` (new), `scripts/spike-hooks.ts` (new) | verification |
| `README.md`, `docs/STATUS.md` | docs |

---

### Task 1: Spike — capture real hook payloads

Confirms the payload facts the spec flags before code depends on them.

**Files:**
- Create: `scripts/spike-hooks.ts`
- Create (scratch output, not committed): `<scratchpad>/hook-payloads.jsonl`

**Interfaces:**
- Produces: a written findings block appended to the spec's §11 as "Spike results (2026-11-10)", which Tasks 2–3 read.

- [ ] **Step 1:** Write `scripts/spike-hooks.ts`: starts a bare `http.createServer` on port 4479 that appends every POST body as one JSON line to the path in argv[2] and answers `{}`; writes a temp `CLAUDE_CONFIG_DIR` copy of the user's `~/.claude` **settings only** (copy `settings.json` and `.credentials.json` if present into a temp dir) with `hooks` for every event in the spec's §3 table pointing at `http://127.0.0.1:4479/hook`; then runs `claude -p "Use the Agent tool once (subagent_type general-purpose, description 'spike child') to list the files in the current folder, then reply done." --permission-mode bypassPermissions --session-id <uuid> --no-session-persistence --setting-sources user` with `CLAUDE_CONFIG_DIR` set to the temp dir and cwd = the repo; waits for exit, then closes the server.
  - If the temp config dir breaks auth, fall back to adding the hooks to the real `~/.claude/settings.json` for the run and restoring the original bytes in a `finally`. Ledger whichever was used.
- [ ] **Step 2:** Run `npx tsx scripts/spike-hooks.ts <scratchpad>/hook-payloads.jsonl`.
  Expected: the file has `SessionStart`, `UserPromptSubmit`, `PreToolUse` (tool `Agent`), `SubagentStart`, events with `agent_id`, `SubagentStop`, `PostToolUse` (tool `Agent`), `Stop`, `SessionEnd`.
- [ ] **Step 3:** Answer, from the file, and append to spec §11 as "Spike results": (a) do events with `agent_id` carry the **parent** `session_id`? (b) exact path of the subagent id in `PostToolUse(Agent).tool_response` (`agentId`?); (c) does `--session-id` show as `session_id` (with `--no-session-persistence`)? (d) `cwd` form on Windows (case, short name?); (e) is `SubagentStart.agent_type` equal to `tool_input.subagent_type`?
  Interactive facts (permission prompt, `AskUserQuestion`, Esc interrupt marker text, `/clear`) cannot be produced headless: they are checked in Task 7's manual run, and the interrupt marker is a constant in Task 3 (`INTERRUPT_MARKER = "[Request interrupted by user"`) to confirm then.
- [ ] **Step 4:** If (a) is "no": record a ruling that `normalizeHookEvent` derives the parent id from `agent_transcript_path`/`transcript_path` (the segment before `/subagents/`). If (c) is "no": record a ruling that job sessions are matched by `cwd` + start time instead (Task 6).
- [ ] **Step 5:** Suggest commit message: `Badger spike: hook payload capture script`.

---

### Task 2: Shared types and the normaliser

**Files:**
- Create: `src/shared/agents.ts`, `src/server/agents/normalize.ts`, `scripts/try-agents.ts`

**Interfaces:**
- Produces (`src/shared/agents.ts`):
  ```ts
  export const HOOKS_VERSION = 1;
  export const HOOK_SUBSCRIPTIONS: { event: string; matcher?: string }[]; // exactly spec §3's table
  export type SessionStatus = "working" | "waiting" | "idle" | "unknown" | "ended";
  export type ChildStatus = "running" | "waiting" | "done" | "failed";
  export type WaitKind = "permission" | "question" | "input";
  export interface AgentChildView { key: string; agentId?: string; agentType: string; description: string; prompt?: string;
    status: ChildStatus; activity?: string; result?: string; error?: string; startedAt: string; endedAt?: string }
  export interface AgentSessionView { sessionId: string; name: string; cwd: string; status: SessionStatus; waitingOn?: WaitKind;
    unseen: boolean; activity?: string; lastMessage?: string; startedAt: string; lastEventAt: string; endedAt?: string;
    runningChildren: number; children: AgentChildView[]; ferretJob?: { id: string; label: string };
    reviews: { id: string; title: string }[]; proposals: { id: string; title: string }[] }
  ```
  `status` in the view is the **displayed** status: a session whose own status is not `waiting` but has a `waiting` child shows `waiting` (spec §3 roll-up); `key` is a stable React key (`agentId ?? toolUseId`).
- Produces (`src/server/agents/normalize.ts`):
  ```ts
  export type AgentEvent = { at: number; seq: number; v?: number; sessionId: string; agentId?: string; agentType?: string;
    event: string; cwd: string; source?: string; title?: string; toolName?: string; toolUseId?: string;
    toolInput?: Record<string, unknown>; toolResponse?: unknown; notificationType?: string; lastMessage?: string;
    error?: string; transcriptPath?: string; agentTranscriptPath?: string };
  export function normalizeHookEvent(body: unknown, opts: { v?: number; now?: number }): AgentEvent | null;
  export function toolSummary(toolName: string, input: Record<string, unknown> | undefined, cwd: string): string;
  export function normPath(p: string): string;            // resolve; win32: realpathSync.native when it exists, lower-case
  export function samePath(a: string, b: string): boolean;
  export function isInside(child: string, parent: string): boolean;
  ```
  `seq` is a module-level counter (monotonic within the process) — the arrival stamp for spec rule 6.

- [ ] **Step 1:** Write `src/shared/agents.ts` as above.
- [ ] **Step 2:** Write `normalize.ts`. `normalizeHookEvent` returns `null` when: body is not a plain object; `session_id` or `hook_event_name` is not a non-empty string; body has `cursor_version` (rule 7); event is `SessionStart` and `agent_id` is set (rule 5). It copies the snake_case fields into `AgentEvent`; drops `tool_input` keys `content`, `new_string`, `old_string`, `edits` (big `Write`/`Edit` bodies — only `file_path` is needed). Apply Task 1 ruling (a) if any.
  `toolSummary` per spec §5: `Edit|Write|Read|NotebookEdit <rel file_path>`, `Bash <command first 60>`, `Agent <description>`, `Grep <pattern>`, `Glob <pattern>`, `WebFetch <host of url>`, `mcp__<server>__<tool>` → `<server>: <tool>`, else the tool name. Paths relative to `cwd` with forward slashes when inside it.
- [ ] **Step 3:** Start `scripts/try-agents.ts` with a section "normalise" that prints `ok:` lines (throw on failure, like `try-proposal.ts`) for: `null` on `[]`, `"x"`, `{}`, `{hook_event_name:"Stop"}`, a Cursor payload, `SessionStart` with `agent_id`; a `PreToolUse(Write)` with a 100 kB `content` keeps `file_path` and drops `content`; `toolSummary("Edit",{file_path:"C:\\r\\src\\a.ts"},"c:\\r") === "Edit src/a.ts"`; `toolSummary("mcp__review-app__submit_review",{},"") === "review-app: submit_review"`; `samePath("c:\\Users\\X", "C:\\users\\x")` is true on win32; `isInside("C:\\h\\sandbox\\a", "c:\\h\\sandbox")` is true and `isInside("c:\\h\\sandbox2", "c:\\h\\sandbox")` is false.
- [ ] **Step 4:** Run `npx tsx scripts/try-agents.ts` → all `ok:` lines, exit 0. Run `npm run typecheck` → no errors.
- [ ] **Step 5:** Suggest commit message: `Agents: hook event types and normaliser`.

---

### Task 3: AgentStore — the state rules

**Files:**
- Create: `src/server/agents/agent-store.ts`
- Modify: `scripts/try-agents.ts` (section "store")

**Interfaces:**
- Consumes: `AgentEvent`, `toolSummary`, `samePath`, `isInside` (Task 2); `LiveSession` from `src/server/claude-sessions.ts`.
- Produces:
  ```ts
  export interface AgentStoreOptions { file: string; log?: (m: string) => void; now?: () => number;
    readTail?: (transcriptPath: string) => Promise<string>; ignore?: (e: AgentEvent) => boolean }
  export class AgentStore extends EventEmitter {           // emits "change" with { type: "agents-changed" }
    constructor(opts: AgentStoreOptions);
    load(): Promise<void>;                                  // prune ended > 24 h
    apply(e: AgentEvent): void;                              // sync, in-memory, debounced snapshot
    reconcile(live: LiveSession[]): Promise<void>;          // liveness + names + unknown rows + interrupt check
    markSeen(sessionId: string): boolean;
    clearEnded(): number;
    hooksVersionSeen(): number | undefined;                 // highest `v` received
    views(join: (s: AgentSessionView) => Pick<AgentSessionView, "reviews" | "proposals" | "ferretJob">): AgentSessionView[];
    flush(): Promise<void>;                                 // write snapshot now (tests/scripts/shutdown)
  }
  export const INTERRUPT_MARKER = "[Request interrupted by user";
  ```
  Internal session record = spec §4 `AgentSession` plus `pid?`, `lastStatusSeq`, `everActive` (for rule 8), `pendingSpawns` (PreToolUse(Agent) not yet joined). Child records = spec §4 `AgentChild` plus `toolUseId`.

Rules to implement (spec §3, numbered as there):
- Session-level events (no `agentId`): `UserPromptSubmit` → working, activity "thinking", `unseen=false`; `PreToolUse` → working, activity = summary, `AskUserQuestion` → waiting/question; `PostToolUse`/`PostToolUseFailure` → working (clears waiting); `PermissionRequest` → waiting/permission; `Notification` `permission_prompt` → waiting/permission, `elicitation_dialog`|`agent_needs_input` → waiting/input, `idle_prompt` → idle only if currently working/waiting (rule 2); `Stop` → idle (or working while any child is `running`, rule 4), `lastMessage`, `unseen = everActive`; `SessionEnd` → ended.
- Events with `agentId` (rule 3): update only that child (activity, status `waiting` on `PermissionRequest`/elicitation, back to `running` on its next event); `SubagentStart` → join + running; `SubagentStop` → done + result; when the last running child stops and the session got `Stop` while children ran, session → idle + `unseen = everActive`.
- `PreToolUse(Agent)` (no agentId) → push pending spawn `{toolUseId, description, prompt, subagent_type}`; `SubagentStart` joins the oldest pending of the same session with equal `subagent_type`, else the oldest; `PostToolUse(Agent)` re-keys by `toolUseId` → `tool_response.agentId` (path per Task 1(b)) and sets done/result from `content` if the child is not already done; `PostToolUseFailure(Agent)` → failed/error. A `SubagentStart` with no pending spawn and empty `agentType` is ignored (internal agent).
- `SessionStart`: `compact` keeps status and children; `clear`/`resume`/`startup` create the row if missing (status `idle`, `everActive=false`). The previous row with the same registry `pid` is ended during `reconcile` (rule 5).
- Any event for an `ended` session revives it. Rule 6: a status change whose `seq` is lower than `lastStatusSeq` is skipped (activity still updates).
- `reconcile(live)`: copy `name`/`pid` from registry entries joined by `samePath`-insensitive `sessionId` equality; registry sessions with no row → row `unknown`; rows whose `pid` is set but absent from `live` → ended; rows never in registry with no event for 5 min → ended; two live rows with the same pid → the older one ended; rows `working` with no event for 60 s and a `transcriptPath` → `readTail` (last 4 kB) contains `INTERRUPT_MARKER` → idle. Cap 200 sessions (drop oldest ended first), 100 children (drop oldest done).
- `ignore(e)` (wired in Task 6) is called first in `apply`; returning true drops the event.

- [ ] **Step 1:** Implement `AgentStore` per the above. Snapshot: `JSON.stringify` of records to `file` via temp + rename, debounced 2 s, same pattern as `ProposalStore`.
- [ ] **Step 2:** Add try-agents "store" section with a fake clock and `readTail` stub, printing `ok:` for: a recorded sequence (SessionStart → UserPromptSubmit → 7× PreToolUse(Agent) with descriptions `review: 1..7` → 7× SubagentStart → per-child PreToolUse with agentId → session `Stop` while children run) yields 7 running children with the right descriptions and session status `working`; then 7× SubagentStop → all done with results, session `idle`, `unseen` true; a late child `PostToolUse` after that leaves the session `idle` (rule 3); `PermissionRequest` → waiting/permission, then `PostToolUse` → working (rule 1); a child `PermissionRequest` → the view shows the session `waiting`, child's next event clears it; `Notification(idle_prompt)` on a working session → idle, on an idle one → unchanged, and never `waiting`; `SessionStart(compact)` keeps working + children; an event with a lower `seq` does not change status (rule 6); `reconcile([])` ends a row with a pid, and a registry-only session appears as `unknown`; 60 s silent working + tail containing the marker → idle; `markSeen` clears `unseen`; a session idle on first sight (`SessionStart` then `Stop` with no prompt) has `unseen` false; `flush()` + new store `load()` restores the rows.
- [ ] **Step 3:** Run `npx tsx scripts/try-agents.ts` → all `ok:`. `npm run typecheck` → clean.
- [ ] **Step 4:** Suggest commit message: `Agents: agent store with session/subagent state rules`.

---

### Task 4: Routes and server wiring

**Files:**
- Create: `src/server/agents/routes.ts`
- Modify: `src/server/index.ts` (build store, mount before `/api` router, reconcile timer, close), `src/server/api.ts:274-292` (SSE also listens to `agents`), `src/shared/api-types.ts` (`StoreEvent` adds `{ type: "agents-changed" }`), `src/desktop/main.ts` (ignore the new event type where it narrows), `scripts/try-agents.ts` (section "http")

**Interfaces:**
- Consumes: `AgentStore` (Task 3), `normalizeHookEvent` (Task 2), `listLiveSessions`.
- Produces:
  ```ts
  export function mountAgentsRoutes(app: express.Express, deps: { agents: AgentStore;
    join: (s: AgentSessionView) => Pick<AgentSessionView, "reviews" | "proposals" | "ferretJob"> }): void;
  ```
  Routes: `POST /api/hooks` (own `express.json({ limit: "2mb" })`; parser error → `200 {}`; respond `res.json({})` first, then `setImmediate` → normalise with `v` from `req.query.v` → `agents.apply`); `GET /api/agents` → `{ sessions }`; `POST /api/agents/:sessionId/seen` → `{ ok }` or 404; `DELETE /api/agents/ended` → `{ removed }`. Mounted in `createApp` **before** `app.use("/api", createApiRouter(...))` so the router's 1 MB parser never sees `/api/hooks`.
  `RunningServer` gains `agents: AgentStore`. `ServerOptions` gains `listLive?: () => Promise<LiveSession[]>` (default `listLiveSessions`) so scripts can fake the registry.
  `join` in `index.ts`: reviews from `store` whose `sessionId === s.sessionId` (`{id, title: repoName + scope label}` as the switcher shows them), proposals from `proposals` likewise (`{id, title}`), `ferretJob` from Task 6 (stub returning `undefined` here).

- [ ] **Step 1:** Implement routes and wiring; reconcile every 10 s via `setInterval(...).unref()`, cleared in `close()`, which also calls `agents.flush()`. Agents file: `<home>/agents.json`.
- [ ] **Step 2:** try-agents "http" section: start `startServer({ port: 0, home: <temp>, listLive: async () => [] })`, POST the Task 3 sequence to `/api/hooks?v=1`, then check `GET /api/agents` returns one session with 7 children; a 3 MB body answers 200 and is ignored; `POST` with `text/plain` answers 200; `GET /api/events` receives `agents-changed` within 1 s of a POST; `DELETE /api/agents/ended` after a `SessionEnd` returns `removed: 1`; response time of `/api/hooks` for a 1 MB body < 100 ms.
- [ ] **Step 3:** Run try-agents → all `ok:`; `npm run typecheck`; `npm test` → 154 passed.
- [ ] **Step 4:** Suggest commit message: `Agents: /api/hooks and /api/agents endpoints`.

---

### Task 5: Hook installation and connection status

**Files:**
- Create: `src/server/agents/hooks-install.ts`
- Modify: `src/server/claude.ts` (status + connect), `src/shared/api-types.ts` (`ClaudeStatus`), `src/server/index.ts` (pass port + agents to the integration), `tests/server/claude.test.ts` / `claude-api.test.ts` (only where the status shape or connect message is asserted), `scripts/try-agents.ts` (section "install")

**Interfaces:**
- Produces:
  ```ts
  export function hookUrl(port: number): string;            // `http://127.0.0.1:${port}/api/hooks?v=${HOOKS_VERSION}`
  export function isFerretHookUrl(u: unknown): boolean;     // /^http:\/\/127\.0\.0\.1:\d+\/api\/hooks(\?|$)/
  export type InstallResult = { ok: true; changed: boolean } | { ok: false; reason: string; snippet: string };
  export async function installHooks(claudeHome: string, port: number): Promise<InstallResult>;
  export async function hooksState(claudeHome: string, port: number): Promise<"ok" | "missing" | "outdated">;
  ```
  `ClaudeStatus` gains `hooksInstalled: boolean; hooksOutdated?: boolean`; `connected` also requires `hooksInstalled && !hooksOutdated`. `ClaudeIntegrationOptions` gains `port: () => number`. `connect()` calls `installHooks` after skills; its message appends "Restart your Claude chats so they pick up Ferret's hooks (hooks only run in folders you've trusted)." or, on `ok:false`, the reason plus the snippet.
  `hooksState`: "missing" when no Ferret hook URL for any subscribed event; "outdated" when some subscribed event lacks one, or a URL's port ≠ `port`, or its `v` < `HOOKS_VERSION`.

- [ ] **Step 1:** Implement `installHooks` per spec §7: read `settings.json` (absent → `{}`); invalid JSON or `hooks` present but not an object whose values are arrays → `{ok:false}` with the snippet (`JSON.stringify({hooks: <ferret entries>}, null, 2)`); for every event key, remove Ferret items from each group's `hooks` array, drop groups left with empty `hooks`, drop event keys left empty; add one group per `HOOK_SUBSCRIPTIONS` entry (`{ matcher?, hooks: [ferretItem] }`); if the result deep-equals the original → `{ok:true, changed:false}` without writing; else write `settings.json.tmp`, re-read + `JSON.parse` + deep-compare, then rename. Preserve 2-space indent.
- [ ] **Step 2:** try-agents "install" section on a temp dir: fresh dir → creates all subscribed events; second run → `changed:false`; existing user hook in `PreToolUse` with matcher `Bash` and a group mixing a user command + an old Ferret URL on port 4400 → user items survive, the old URL is gone, new URL present once; invalid JSON file → `ok:false` and file bytes unchanged; `hooksState` → "missing" before, "ok" after, "outdated" with port 4400 or `v=0`.
- [ ] **Step 3:** Run try-agents, `npm run typecheck`, `npm test` (fix asserted status shapes only) → 154 passed.
- [ ] **Step 4:** Suggest commit message: `Agents: install Ferret hooks via Update Claude`.

---

### Task 6: Ferret's own runs — label jobs, hide couriers

**Files:**
- Modify: `src/server/claude-runner.ts` (`RunOptions.sessionId?: string` → `--session-id`), `src/server/jobs.ts` (assign `randomUUID()` to each job's run; store on `Job.sessionId`), `src/shared/api-types.ts` (`Job.sessionId?: string`), `src/server/index.ts` (`ignore` + `join.ferretJob`), `scripts/try-agents.ts` (section "ferret runs")

**Interfaces:**
- Consumes: `isInside` (Task 2), `AgentStoreOptions.ignore` (Task 3), `join` (Task 4).
- Produces: `ignore(e) = isInside(e.cwd, jobs.sandboxDir) && !jobs.bySession(e.sessionId)`; `JobManager.bySession(sessionId): Job | undefined`; `join.ferretJob = job ? { id, label } : undefined`. The view's `name` for a job session is `"Ferret review"` for `kind === "review"`, else the job label.

Ruling carried from planning: the spec said "drop events whose cwd is inside the sandbox", but review/draft jobs also run with `cwd = sandboxDir` (`prompts.ts:153,194,215`), so the filter keys on "sandbox **and** not a known job session". All job kinds (review, draft, explain) are shown, labelled by job label. If Task 1(c) found `--session-id` is not honoured, follow the Task 1 ruling instead.

- [ ] **Step 1:** Implement. `--session-id` is pushed by `buildClaudeArgs` only when `o.sessionId` is set; `deliver.ts` stays without it.
- [ ] **Step 2:** try-agents "ferret runs": with a fake `JobManager` (or the real one with fake runner) — event with sandbox cwd and unknown session → not in `/api/agents`; same with a job's sessionId → present with `ferretJob` and name "Ferret review"; `buildClaudeArgs({...sessionId:"u"})` contains `--session-id u`.
- [ ] **Step 3:** Run try-agents, `npm run typecheck`, `npm test` → 154 passed (update `tests/server` arg assertions only if they compare the full args array).
- [ ] **Step 4:** Suggest commit message: `Agents: show Ferret's review jobs, hide courier runs`.

---

### Task 7: UI — rail and drawer

**Files:**
- Create: `src/ui/useAgents.ts`, `src/ui/components/AgentsRail.tsx`, `src/ui/components/AgentsDrawer.tsx`
- Modify: `src/ui/api.ts` (`fetchAgents`, `markAgentSeen`, `clearEndedAgents`), `src/ui/App.tsx` (wrap the existing `.main` blocks: `<div className="agents-layout"><AgentsRail/>{open && <AgentsDrawer/>}<existing main/></div>`; `g`/`Esc` keys), `src/ui/styles.css`, `tests/ui/App.test.tsx` (mock the new api functions only)

**Interfaces:**
- Consumes: `GET /api/agents`, `POST /api/agents/:id/seen`, `DELETE /api/agents/ended`, SSE `agents-changed` (Task 4); `AgentSessionView` (Task 2); `useProposals`'s select-by-id and the review selection already in `App.tsx` for chips.
- Produces:
  ```ts
  export function useAgents(): { sessions: AgentSessionView[]; open: boolean; setOpen(o: boolean): void; toggle(): void;
    seen(sessionId: string): void; clearEnded(): void; hasEvents: boolean };
  ```
  `hasEvents` = any session not `unknown` ever seen (drives the empty state).

UI per spec §8:
- Rail 32 px, dots: violet `#a98bff` pulsing (CSS keyframes, `prefers-reduced-motion` → no animation) = waiting; green = working; grey = idle; grey + ✓ = idle & unseen; hollow ring = unknown. Running-children count as a small number under the dot; "F" badge for `ferretJob`. `title` attribute = `name — activity`. Ended sessions not shown. Clicking the rail toggles the drawer.
- Drawer 320 px, pushes content (flex sibling, `transition: width 150ms`). Session row: dot, name, repo basename (`cwd`), waiting kind label ("needs permission" / "asked a question" / "needs input"), activity, relative time ("2 min ago", refreshed every 30 s), `lastMessage` dimmed when idle; chips `review` / `proposal` / `job` switch mode and select. Opening (clicking) a row calls `seen`. Children indented: status dot, description, `agentType`, duration, live activity while running; done/failed greyed with result/error in a `<details>`. "Ended" `<details>` group at the bottom with "Clear ended". Empty state text: "No hook events yet. Click Update Claude in the header, then restart your chats."
- Keys: `g` toggles (ignored when focus is in an input/textarea); `Esc` closes only while open and stops propagation; otherwise existing handlers run.

- [ ] **Step 1:** Implement `useAgents` (fetch on mount, refetch on `agents-changed` debounced 250 ms, `open` persisted in `localStorage["ferret.agentsPanel.open"]` with try/catch) and the two components; wire into `App.tsx` for both modes.
- [ ] **Step 2:** `npm run typecheck`, `npm test` → 154 passed.
- [ ] **Step 3:** Visual check: run the server with try-agents's recorded sequence posted (`npx tsx scripts/try-agents.ts --serve` keeps the server up on :4480 after posting — add that flag), then `SHOT_URL=http://127.0.0.1:4480 npm run screenshot` into the scratchpad with the drawer open and closed; read both screenshots. Expected: rail at the left with dots; drawer shows one session with 7 children greyed with results; nothing overlaps the review/proposal panes.
- [ ] **Step 4:** Suggest commit message: `Agents: agents rail and drawer`.

---

### Task 8: Docs, manual end-to-end, and the interactive facts

**Files:**
- Modify: `README.md` (a "Agents: watching your agents" section: what it shows, Update Claude + restart chats, colours, `g`, privacy note that hook payloads stay on the machine), `docs/STATUS.md`, spec §11 (manual results), `src/server/agents/agent-store.ts` only if the interrupt marker differs

- [ ] **Step 1:** `npm run desktop:dev`; Michał (or the executor, telling Michał what to click) clicks **Update Claude**, restarts two VS Code chats. Then: in chat A run `/code-review` (or any task spawning ≥3 agents); in chat B trigger a permission prompt, answer it; trigger `AskUserQuestion`; press Esc mid-turn; run `/clear`.
  Expected: A shows its children appear, work, finish and stay greyed with results; B pulses violet on the prompt and question and turns green after answering; after Esc B turns grey within ~60 s; after `/clear` B's old row ends and a new one appears; closing a window ends its row at the next reconcile (≤10 s).
- [ ] **Step 2:** Record outcomes in spec §11; if the interrupt marker text differs, update `INTERRUPT_MARKER` and re-run try-agents.
- [ ] **Step 3:** `npm run typecheck`, `npm test` → 154 passed, `npx tsx scripts/try-agents.ts` → all `ok:`.
- [ ] **Step 4:** Suggest commit message: `Agents: docs and end-to-end check`.
