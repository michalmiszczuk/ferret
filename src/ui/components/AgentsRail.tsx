// Badger collapsed: one dot per live Claude session down the left edge. Violet pulse = blocked on you.
import type { AgentSessionView } from "../../shared/agents";

export function dotClass(s: Pick<AgentSessionView, "status" | "unseen">): string {
  if (s.status === "idle" && s.unseen) return "agents-dot idle unseen";
  return `agents-dot ${s.status}`;
}

export function AgentDot({ s }: { s: Pick<AgentSessionView, "status" | "unseen"> }) {
  return <span className={dotClass(s)} aria-hidden="true">{s.status === "idle" && s.unseen ? "✓" : null}</span>;
}

export const WAIT_LABEL = { permission: "needs permission", question: "asked a question", input: "needs input" } as const;

export function AgentsRail({ sessions, open, onToggle }: { sessions: AgentSessionView[]; open: boolean; onToggle: () => void }) {
  const live = sessions.filter((s) => s.status !== "ended");
  const waiting = live.filter((s) => s.status === "waiting").length;
  return (
    <button
      className={`agents-rail${open ? " open" : ""}`}
      onClick={onToggle}
      title={open ? "Hide agents (g)" : "Show agents (g)"}
      aria-label={`${open ? "Hide" : "Show"} agents: ${live.length} live${waiting ? `, ${waiting} waiting for you` : ""}`}
      aria-expanded={open}
    >
      <span className="agents-rail-label">Badger</span>
      {live.map((s) => (
        <span key={s.sessionId} className="agents-rail-item" title={`${s.name} — ${s.status === "waiting" && s.waitingOn ? WAIT_LABEL[s.waitingOn] : s.activity ?? s.status}`}>
          <AgentDot s={s} />
          {s.ferretJob && <span className="agents-badge">F</span>}
          {s.runningChildren > 0 && <span className="agents-count">{s.runningChildren}</span>}
        </span>
      ))}
    </button>
  );
}
