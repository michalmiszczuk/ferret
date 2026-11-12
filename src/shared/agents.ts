// Badger: Ferret's view of the Claude Code sessions on this machine and the subagents they spawn, fed by Claude Code
// http hooks (spec: docs/superpowers/specs/2026-11-10-agents-strip-design.md).

/** Bump whenever HOOK_SUBSCRIPTIONS changes: installed hooks with a lower `v` are reported as outdated. */
export const HOOKS_VERSION = 1;

/** The hook events Ferret subscribes to, with their matchers (spec §3). Single source for setup and docs. */
export const HOOK_SUBSCRIPTIONS: { event: string; matcher?: string }[] = [
  { event: "SessionStart", matcher: "^(startup|resume|clear|compact)$" },
  { event: "SessionEnd" },
  { event: "UserPromptSubmit" },
  { event: "PreToolUse" },
  { event: "PostToolUse" },
  { event: "PostToolUseFailure" },
  { event: "SubagentStart" },
  { event: "SubagentStop" },
  { event: "PermissionRequest" },
  { event: "Notification", matcher: "permission_prompt|elicitation_dialog|agent_needs_input|idle_prompt" },
  { event: "Stop" },
];

export type SessionStatus = "working" | "waiting" | "idle" | "unknown" | "ended";
export type ChildStatus = "running" | "waiting" | "done" | "failed";
export type WaitKind = "permission" | "question" | "input";

export interface AgentChildView {
  /** Stable React key: agentId once known, else the Agent tool call id. */
  key: string;
  agentId?: string;
  agentType: string;
  description: string;
  prompt?: string;
  status: ChildStatus;
  activity?: string;
  result?: string;
  error?: string;
  startedAt: string;
  endedAt?: string;
}

export interface AgentSessionView {
  sessionId: string;
  name: string;
  cwd: string;
  /** Displayed status: a session with a waiting child shows "waiting". */
  status: SessionStatus;
  waitingOn?: WaitKind;
  /** Finished a turn Michał hasn't looked at yet. */
  unseen: boolean;
  activity?: string;
  lastMessage?: string;
  startedAt: string;
  lastEventAt: string;
  endedAt?: string;
  runningChildren: number;
  children: AgentChildView[];
  ferretJob?: { id: string; label: string };
  reviews: { id: string; title: string }[];
  proposals: { id: string; title: string }[];
}
