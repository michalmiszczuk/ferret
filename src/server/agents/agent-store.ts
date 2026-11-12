// Badger's state: every Claude Code session seen through hooks or the ~/.claude/sessions registry, and the subagents it
// spawned. Applies the state rules of spec §3 (numbered there), reconciles with the registry, snapshots to disk.
import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { AgentChildView, AgentSessionView, ChildStatus, SessionStatus, WaitKind } from "../../shared/agents";
import type { LiveSession } from "../claude-sessions";
import { toolSummary, type AgentEvent } from "./normalize";

/** Claude Code writes this into the transcript when the user presses Esc mid-turn (no hook fires for it). */
export const INTERRUPT_MARKER = "[Request interrupted by user";

const MAX_SESSIONS = 200;
const MAX_CHILDREN = 100;
const SNAPSHOT_DEBOUNCE_MS = 2_000;
const HEADLESS_END_MS = 5 * 60_000;
const INTERRUPT_CHECK_MS = 60_000;
const PRUNE_ENDED_MS = 24 * 60 * 60_000;
const LAST_MESSAGE_MAX = 300;
const CHILD_TEXT_MAX = 500;

interface Child {
  agentId?: string;
  toolUseId?: string;
  agentType: string;
  description: string;
  prompt?: string;
  status: ChildStatus;
  waitingOn?: WaitKind;
  activity?: string;
  result?: string;
  error?: string;
  startedAt: number;
  endedAt?: number;
  /** Launched in the background (PostToolUse said async_launched): may outlive the turn's Stop. */
  async?: boolean;
  /** Spawned by a subagent rather than the main chat. */
  nested?: boolean;
}

interface Session {
  sessionId: string;
  name?: string; // registry name
  title?: string; // session_title from hooks
  cwd: string;
  status: SessionStatus;
  waitingOn?: WaitKind;
  unseen: boolean;
  /** Has been working at least once while Ferret watched (rule 8: idle on first sight is not "done"). */
  everActive: boolean;
  activity?: string;
  lastMessage?: string;
  startedAt: number;
  lastEventAt: number;
  endedAt?: number;
  pid?: number;
  inRegistry: boolean;
  lastStatusSeq: number;
  /** Got Stop while children were running: turns idle when the last one stops (rule 4). */
  stopWhileChildren: boolean;
  transcriptPath?: string;
  interruptChecked: boolean;
  /** Registry reads in a row that didn't list this session (one bad read must not end it). */
  missed?: number;
  children: Child[];
}

export interface AgentStoreOptions {
  file: string;
  log?: (m: string) => void;
  now?: () => number;
  /** Reads the last few KB of a transcript (interrupt check). Default: fs. */
  readTail?: (transcriptPath: string) => Promise<string>;
  /** Called first in apply(); true drops the event (Ferret's courier runs). */
  ignore?: (e: AgentEvent) => boolean;
}

export type AgentsJoin = (s: AgentSessionView) => Pick<AgentSessionView, "reviews" | "proposals" | "ferretJob">;

const clip = (s: string | undefined, n: number) => (s && s.length > n ? `${s.slice(0, n - 1)}…` : s);
const iso = (ms: number) => new Date(ms).toISOString();

async function defaultReadTail(p: string): Promise<string> {
  const h = await fs.open(p, "r");
  try {
    const { size } = await h.stat();
    const len = Math.min(size, 4096);
    const buf = Buffer.alloc(len);
    await h.read(buf, 0, len, size - len);
    return buf.toString("utf8");
  } finally {
    await h.close();
  }
}

/** Text of a foreground Agent call's result (`content` is a string or an array of text blocks). */
function agentResultText(resp: Record<string, unknown>): string | undefined {
  const c = resp.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    const t = c.map((b) => (b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : "")).join("\n");
    return t.trim() || undefined;
  }
  return undefined;
}

const running = (c: Child) => c.status === "running" || c.status === "waiting";

export class AgentStore extends EventEmitter {
  private sessions = new Map<string, Session>();
  private saveTimer?: NodeJS.Timeout;
  private maxV?: number;
  private readonly now: () => number;
  private readonly readTail: (p: string) => Promise<string>;

  constructor(private readonly opts: AgentStoreOptions) {
    super();
    this.now = opts.now ?? Date.now;
    this.readTail = opts.readTail ?? defaultReadTail;
  }

  async load(): Promise<void> {
    try {
      const data = JSON.parse(await fs.readFile(this.opts.file, "utf8")) as { sessions?: Session[]; maxV?: number };
      const cutoff = this.now() - PRUNE_ENDED_MS;
      for (const s of data.sessions ?? []) {
        if (s.status === "ended" && (s.endedAt ?? 0) < cutoff) continue;
        // Events may have been missed while Ferret was closed: nothing is trusted to be still running or waiting.
        // A live row is "unknown" until its next event; the registry reconcile ends the ones that are gone.
        if (s.status !== "ended") {
          Object.assign(s, { status: "unknown", waitingOn: undefined, activity: undefined, stopWhileChildren: false, missed: 0 });
          for (const c of s.children) if (running(c)) Object.assign(c, { status: "done", waitingOn: undefined, activity: undefined, endedAt: c.endedAt ?? s.lastEventAt });
        }
        this.sessions.set(s.sessionId, { ...s, lastStatusSeq: 0 }); // seq restarts with the process
      }
      this.maxV = data.maxV;
    } catch {
      // first run
    }
  }

  hooksVersionSeen(): number | undefined {
    return this.maxV;
  }

  // ------------------------------------------------------------------ events

  apply(e: AgentEvent): void {
    if (this.opts.ignore?.(e)) return;
    if (e.v !== undefined && (this.maxV === undefined || e.v > this.maxV)) this.maxV = e.v;
    let s = this.sessions.get(e.sessionId);
    if (!s) {
      s = {
        sessionId: e.sessionId, cwd: e.cwd, status: "idle", unseen: false, everActive: false, startedAt: e.at,
        lastEventAt: e.at, inRegistry: false, lastStatusSeq: 0, stopWhileChildren: false, interruptChecked: false, children: [],
      };
      this.sessions.set(e.sessionId, s);
      this.cap();
    } else if (s.status === "ended" && e.event !== "SessionEnd") {
      s.status = "idle"; // resumed
      s.endedAt = undefined;
    }
    s.lastEventAt = e.at;
    s.interruptChecked = false;
    if (e.cwd) s.cwd = e.cwd;
    if (e.title) s.title = e.title;
    if (e.transcriptPath && !e.agentId) s.transcriptPath = e.transcriptPath;
    if (s.status === "unknown") s.status = "idle";

    if (e.agentId) this.applyChild(s, e);
    else this.applySession(s, e);
    this.changed();
  }

  private setStatus(s: Session, e: AgentEvent, status: SessionStatus, waitingOn?: WaitKind): boolean {
    if (e.seq < s.lastStatusSeq) return false; // rule 6: an older report arrived late
    s.lastStatusSeq = e.seq;
    s.status = status;
    s.waitingOn = status === "waiting" ? waitingOn : undefined;
    if (status === "working" || status === "waiting") s.everActive = true;
    return true;
  }

  private finishTurn(s: Session, e: AgentEvent): void {
    if (this.setStatus(s, e, "idle")) {
      s.activity = undefined;
      s.unseen = s.everActive;
      s.stopWhileChildren = false;
    }
  }

  private applySession(s: Session, e: AgentEvent): void {
    const summary = e.toolName ? toolSummary(e.toolName, e.toolInput, s.cwd) : undefined;
    switch (e.event) {
      case "SessionStart":
        break; // rule 5: compact keeps everything; a new row starts idle
      case "UserPromptSubmit":
        if (this.setStatus(s, e, "working")) {
          s.activity = "thinking";
          s.unseen = false;
          s.stopWhileChildren = false;
        }
        break;
      case "PreToolUse":
        if (e.toolName === "AskUserQuestion") {
          if (this.setStatus(s, e, "waiting", "question")) s.activity = "asked a question";
        } else if (this.setStatus(s, e, "working")) {
          s.activity = summary;
        }
        if (e.toolName === "Agent") this.spawn(s, e);
        break;
      case "PostToolUse":
      case "PostToolUseFailure":
        if (s.status === "waiting") this.setStatus(s, e, "working"); // rule 1: no "permission answered" event
        if (e.toolName === "Agent") this.joinAgentResult(s, e);
        break;
      case "PermissionRequest":
        if (this.setStatus(s, e, "waiting", "permission")) s.activity = `permission: ${summary ?? "tool"}`;
        break;
      case "Notification":
        if (e.notificationType === "permission_prompt") this.setStatus(s, e, "waiting", "permission");
        else if (e.notificationType === "elicitation_dialog" || e.notificationType === "agent_needs_input") this.setStatus(s, e, "waiting", "input");
        else if (
          e.notificationType === "idle_prompt" &&
          (s.status === "working" || s.status === "waiting") &&
          !(s.stopWhileChildren && s.children.some(running)) // still waiting for background agents (rule 4)
        )
          this.finishTurn(s, e); // rule 2
        break;
      case "Stop": {
        s.lastMessage = clip(e.lastMessage, LAST_MESSAGE_MAX) ?? s.lastMessage;
        // A foreground Agent call blocks the turn, so one still "running" at Stop never reported back (denied,
        // interrupted): close it. Only background agents and their own spawns can outlive the turn.
        for (const c of s.children) if (running(c) && !c.async && !c.nested) Object.assign(c, { status: "done", endedAt: e.at, activity: undefined, waitingOn: undefined });
        const n = s.children.filter(running).length;
        if (n > 0) {
          // rule 4
          if (this.setStatus(s, e, "working")) {
            s.stopWhileChildren = true;
            s.activity = `waiting for ${n} agent${n === 1 ? "" : "s"}`;
          }
        } else {
          this.finishTurn(s, e);
        }
        break;
      }
      case "SessionEnd":
        s.status = "ended";
        s.waitingOn = undefined;
        s.endedAt = e.at;
        s.activity = undefined;
        for (const c of s.children) if (running(c)) Object.assign(c, { status: "done", endedAt: e.at, activity: undefined });
        break;
    }
  }

  /** PreToolUse(Agent): the child appears right away; its agentId is joined later. */
  private spawn(s: Session, e: AgentEvent, nested = false): void {
    if (e.toolUseId && s.children.some((c) => c.toolUseId === e.toolUseId)) return;
    const i = e.toolInput ?? {};
    const text = (k: string) => (typeof i[k] === "string" ? (i[k] as string) : undefined);
    s.children.push({
      toolUseId: e.toolUseId,
      agentType: text("subagent_type") ?? "general-purpose",
      description: text("description") ?? "agent",
      prompt: clip(text("prompt"), CHILD_TEXT_MAX),
      status: "running",
      startedAt: e.at,
      nested,
    });
    if (s.children.length > MAX_CHILDREN) {
      const idx = s.children.findIndex((c) => !running(c));
      s.children.splice(idx >= 0 ? idx : 0, 1);
    }
  }

  /** PostToolUse/Failure(Agent): the reliable join tool_use_id → agentId; done unless launched async. */
  private joinAgentResult(s: Session, e: AgentEvent): void {
    const c = s.children.find((x) => x.toolUseId && x.toolUseId === e.toolUseId);
    if (!c) return;
    if (e.event === "PostToolUseFailure") {
      Object.assign(c, { status: "failed", error: clip(e.error, CHILD_TEXT_MAX), endedAt: e.at, activity: undefined, waitingOn: undefined });
      this.childStopped(s, e);
      return;
    }
    const r = e.toolResponse && typeof e.toolResponse === "object" ? (e.toolResponse as Record<string, unknown>) : {};
    const agentId = typeof r.agentId === "string" ? r.agentId : undefined;
    if (agentId && c.agentId !== agentId) {
      const other = s.children.find((x) => x !== c && x.agentId === agentId);
      if (other) this.swapRuntime(c, other); // SubagentStart paired them the wrong way round
      else c.agentId = agentId;
    }
    if (r.status === "async_launched") c.async = true;
    else if (c.status !== "done") {
      Object.assign(c, { status: "done", endedAt: e.at, activity: undefined, waitingOn: undefined });
      c.result = clip(agentResultText(r), CHILD_TEXT_MAX) ?? c.result;
      this.childStopped(s, e);
    }
  }

  private swapRuntime(a: Child, b: Child): void {
    const keys = ["agentId", "status", "waitingOn", "activity", "result", "error", "endedAt"] as const;
    for (const k of keys) {
      const t = a[k];
      (a as unknown as Record<string, unknown>)[k] = b[k];
      (b as unknown as Record<string, unknown>)[k] = t;
    }
  }

  private findChild(s: Session, e: AgentEvent): Child | undefined {
    const byId = s.children.find((c) => c.agentId === e.agentId);
    if (byId || e.event !== "SubagentStart") return byId;
    if (!e.agentType) return undefined; // internal agent (prompt suggestion, /btw): not shown, never claims a spawn
    const unjoined = s.children.filter((c) => !c.agentId && running(c));
    const c = unjoined.find((x) => x.agentType === e.agentType) ?? unjoined[0];
    if (c) {
      c.agentId = e.agentId;
      return c;
    }
    const fresh: Child = { agentId: e.agentId, agentType: e.agentType, description: e.agentType, status: "running", startedAt: e.at };
    s.children.push(fresh);
    return fresh;
  }

  /** Events from inside a subagent change only that child (rule 3). */
  private applyChild(s: Session, e: AgentEvent): void {
    const c = this.findChild(s, e);
    if (!c) return;
    const summary = e.toolName ? toolSummary(e.toolName, e.toolInput, s.cwd) : undefined;
    const wait = (k: WaitKind, activity?: string) => {
      if (running(c)) Object.assign(c, { status: "waiting", waitingOn: k, activity: activity ?? c.activity });
    };
    const resume = () => {
      if (c.status === "waiting") Object.assign(c, { status: "running", waitingOn: undefined });
    };
    switch (e.event) {
      case "SubagentStart":
        if (c.status !== "done" && c.status !== "failed") c.status = "running";
        break;
      case "SubagentStop":
        Object.assign(c, { status: "done", endedAt: e.at, activity: undefined, waitingOn: undefined });
        c.result = clip(e.lastMessage, CHILD_TEXT_MAX) ?? c.result;
        this.childStopped(s, e);
        break;
      case "PreToolUse":
        if (e.toolName === "AskUserQuestion") wait("question", "asked a question");
        else {
          resume();
          if (running(c)) c.activity = summary;
        }
        if (e.toolName === "Agent") this.spawn(s, e, true); // nested spawn: same flat list
        break;
      case "PostToolUse":
      case "PostToolUseFailure":
        resume();
        if (e.toolName === "Agent") this.joinAgentResult(s, e);
        break;
      case "PermissionRequest":
        wait("permission", `permission: ${summary ?? "tool"}`);
        break;
      case "Notification":
        if (e.notificationType === "permission_prompt") wait("permission");
        else if (e.notificationType === "elicitation_dialog" || e.notificationType === "agent_needs_input") wait("input");
        break;
      case "Stop":
        resume();
        break;
    }
  }

  private childStopped(s: Session, e: AgentEvent): void {
    if (s.stopWhileChildren && !s.children.some(running)) {
      this.finishTurn(s, e);
    } else if (s.stopWhileChildren) {
      const n = s.children.filter(running).length;
      s.activity = `waiting for ${n} agent${n === 1 ? "" : "s"}`;
    }
  }

  // ------------------------------------------------------------------ registry

  /** `live` null = the registry couldn't be read: skip the registry part rather than ending everything. */
  async reconcile(live: LiveSession[] | null): Promise<void> {
    const now = this.now();
    let changed = false;
    const liveById = new Map((live ?? []).map((l) => [l.sessionId, l]));
    for (const l of live ?? []) {
      const s = this.sessions.get(l.sessionId);
      if (!s) {
        this.sessions.set(l.sessionId, {
          sessionId: l.sessionId, name: l.name, cwd: l.cwd, status: "unknown", unseen: false, everActive: false,
          startedAt: now, lastEventAt: now, pid: l.pid, inRegistry: true, lastStatusSeq: 0, stopWhileChildren: false,
          interruptChecked: false, children: [],
        });
        changed = true;
      } else {
        if (s.name !== l.name || s.pid !== l.pid || !s.inRegistry) {
          Object.assign(s, { name: l.name, pid: l.pid, inRegistry: true });
          changed = true;
        }
        s.missed = 0;
        // Claude Code marks the chat idle in its registry when a turn ends, Esc included. Newer than our last event
        // and we still think it's working → we missed the end of the turn. (Not used for violet rows: what the
        // registry says during a permission prompt is unverified.)
        if (
          s.status === "working" && l.status === "idle" && l.statusUpdatedAt !== undefined && l.statusUpdatedAt > s.lastEventAt &&
          !(s.stopWhileChildren && s.children.some(running))
        ) {
          Object.assign(s, { status: "idle", activity: undefined, stopWhileChildren: false });
          changed = true;
        }
      }
    }
    const end = (s: Session) => {
      Object.assign(s, { status: "ended", endedAt: now, waitingOn: undefined, activity: undefined });
      for (const c of s.children) if (running(c)) Object.assign(c, { status: "done", endedAt: now, activity: undefined });
      changed = true;
    };
    for (const s of this.sessions.values()) {
      if (s.status === "ended") continue;
      if (s.inRegistry) {
        // Process gone, or the same window moved on to a new session id (/clear, resume): rule 5 + liveness.
        // Two missed reads in a row, so a registry file caught mid-write doesn't end a live chat.
        if (live && !liveById.has(s.sessionId)) {
          s.missed = (s.missed ?? 0) + 1;
          if (s.missed >= 2) end(s);
        }
      } else if (now - s.lastEventAt > HEADLESS_END_MS) {
        end(s);
      }
    }
    for (const s of this.sessions.values()) {
      if ((s.status !== "working" && s.status !== "waiting") || s.interruptChecked || !s.transcriptPath || now - s.lastEventAt < INTERRUPT_CHECK_MS) continue;
      s.interruptChecked = true;
      try {
        const tail = await this.readTail(s.transcriptPath);
        const last = tail.trimEnd().split("\n").pop() ?? "";
        if (last.includes(INTERRUPT_MARKER)) {
          Object.assign(s, { status: "idle", activity: undefined, waitingOn: undefined, stopWhileChildren: false, unseen: false });
          changed = true;
        }
      } catch {
        // transcript gone or unreadable
      }
    }
    if (this.cap()) changed = true;
    if (changed) this.changed();
  }

  private cap(): boolean {
    if (this.sessions.size <= MAX_SESSIONS) return false;
    const byAge = [...this.sessions.values()].sort((a, b) => Number(a.status !== "ended") - Number(b.status !== "ended") || a.lastEventAt - b.lastEventAt);
    for (const s of byAge.slice(0, this.sessions.size - MAX_SESSIONS)) this.sessions.delete(s.sessionId);
    return true;
  }

  // ------------------------------------------------------------------ UI actions

  markSeen(sessionId: string): boolean {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    if (s.unseen) {
      s.unseen = false;
      this.changed();
    }
    return true;
  }

  clearEnded(): number {
    let n = 0;
    for (const [id, s] of this.sessions) if (s.status === "ended") (this.sessions.delete(id), n++);
    if (n) this.changed();
    return n;
  }

  views(join: AgentsJoin): AgentSessionView[] {
    const out = [...this.sessions.values()].map((s): AgentSessionView => {
      const waitingChild = s.status !== "ended" ? s.children.find((c) => c.status === "waiting") : undefined;
      const children = s.children.map(
        (c): AgentChildView => ({
          key: c.agentId ?? c.toolUseId ?? `${c.startedAt}`,
          agentId: c.agentId, agentType: c.agentType, description: c.description, prompt: c.prompt, status: c.status,
          activity: c.activity, result: c.result, error: c.error, startedAt: iso(c.startedAt), endedAt: c.endedAt ? iso(c.endedAt) : undefined,
        }),
      );
      const base: AgentSessionView = {
        sessionId: s.sessionId,
        name: s.name ?? s.title ?? (path.basename(s.cwd) || s.sessionId.slice(0, 8)),
        cwd: s.cwd,
        status: waitingChild && s.status !== "waiting" ? "waiting" : s.status,
        waitingOn: waitingChild && s.status !== "waiting" ? waitingChild.waitingOn : s.waitingOn,
        unseen: s.unseen && s.status === "idle",
        activity: waitingChild && s.status !== "waiting" ? `${waitingChild.description}: ${waitingChild.activity ?? "waiting"}` : s.activity,
        lastMessage: s.lastMessage,
        startedAt: iso(s.startedAt),
        lastEventAt: iso(s.lastEventAt),
        endedAt: s.endedAt ? iso(s.endedAt) : undefined,
        runningChildren: s.children.filter(running).length,
        children,
        reviews: [],
        proposals: [],
      };
      const j = join(base);
      return { ...base, ...j, name: j.ferretJob ? j.ferretJob.label : base.name };
    });
    const rank = (v: AgentSessionView) =>
      v.status === "waiting" ? 0 : v.status === "idle" && v.unseen ? 1 : v.status === "working" ? 2 : v.status === "idle" ? 3 : v.status === "unknown" ? 4 : 5;
    return out.sort((a, b) => rank(a) - rank(b) || b.lastEventAt.localeCompare(a.lastEventAt));
  }

  // ------------------------------------------------------------------ persistence

  private changed(): void {
    this.emit("change", { type: "agents-changed" });
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.flush();
    }, SNAPSHOT_DEBOUNCE_MS);
    this.saveTimer.unref?.();
  }

  async flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
    const tmp = `${this.opts.file}.tmp`;
    try {
      await fs.mkdir(path.dirname(this.opts.file), { recursive: true });
      await fs.writeFile(tmp, JSON.stringify({ maxV: this.maxV, sessions: [...this.sessions.values()] }));
      await fs.rename(tmp, this.opts.file);
    } catch (err) {
      this.opts.log?.(`Agents: could not save ${this.opts.file}: ${(err as Error).message}`);
    }
  }
}
