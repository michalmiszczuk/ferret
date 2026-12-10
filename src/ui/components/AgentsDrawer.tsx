// Badger open: every Claude session with what it's doing, its subagents (finished ones stay, greyed, with what they
// returned), and links to the reviews and proposals it sent to Ferret.
import { useEffect, useState } from "react";
import type { AgentChildView, AgentSessionView } from "../../shared/agents";
import { AgentDot, WAIT_LABEL } from "./AgentsRail";

function ago(iso: string, now: number): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

function took(c: AgentChildView, now: number): string {
  const ms = (c.endedAt ? Date.parse(c.endedAt) : now) - Date.parse(c.startedAt);
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

const base = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

function Child({ c, now }: { c: AgentChildView; now: number }) {
  const finished = c.status === "done" || c.status === "failed";
  return (
    <li className={`agents-child ${c.status}`}>
      <div className="agents-child-head">
        <span className={`agents-dot ${c.status === "running" ? "working" : c.status === "waiting" ? "waiting" : c.status === "failed" ? "failed" : "idle"}`} aria-hidden="true" />
        <span className="agents-child-desc">{c.description}</span>
        <span className="agents-meta">
          {c.agentType} · {took(c, now)}
        </span>
      </div>
      {!finished && c.activity && <div className="agents-activity">{c.activity}</div>}
      {finished && (c.result || c.error) && (
        <details className="agents-result">
          <summary>{c.status === "failed" ? "failed" : "result"}</summary>
          <p>{c.error ?? c.result}</p>
        </details>
      )}
    </li>
  );
}

const LINKS_SHOWN = 3;

function Session({ s, now, onSeen, onReview, onProposal, onJob }: {
  s: AgentSessionView; now: number; onSeen: (id: string) => void;
  onReview: (id: string) => void; onProposal: (id: string) => void; onJob: () => void;
}) {
  const what = s.status === "waiting" && s.waitingOn ? WAIT_LABEL[s.waitingOn] : s.status === "unknown" ? "no news yet: updates with this chat's next step (a chat opened before Ferret's hooks needs a restart)" : s.activity;
  // A busy chat can have sent dozens of items: show the newest few (open proposals first), the rest behind "+N more".
  const [allLinks, setAllLinks] = useState(false);
  const shownProposals = allLinks ? s.proposals : s.proposals.slice(0, LINKS_SHOWN);
  const shownReviews = allLinks ? s.reviews : s.reviews.slice(0, Math.max(0, LINKS_SHOWN - shownProposals.length));
  const hidden = s.proposals.length + s.reviews.length - shownProposals.length - shownReviews.length;
  return (
    <li className={`agents-session ${s.status}`} onClick={() => s.unseen && onSeen(s.sessionId)}>
      <div className="agents-session-head">
        <AgentDot s={s} />
        <span className="agents-name">{s.name}</span>
        {s.ferretJob && <span className="agents-badge">F</span>}
        <span className="agents-meta agents-when">{ago(s.lastEventAt, now)}</span>
      </div>
      {base(s.cwd).toLowerCase() !== s.name.toLowerCase() && <div className="agents-repo">{base(s.cwd)}</div>}
      {what && <div className={`agents-activity${s.status === "waiting" ? " waiting" : ""}`}>{what}</div>}
      {s.status !== "working" && s.status !== "waiting" && s.lastMessage && <div className="agents-last">{s.lastMessage}</div>}
      {(s.reviews.length > 0 || s.proposals.length > 0 || s.ferretJob) && (
        <div className="agents-links">
          {shownProposals.map((p) => (
            <button key={p.id} className="chip" onClick={(e) => (e.stopPropagation(), onProposal(p.id))} title={p.title}>
              proposal: {p.title}
            </button>
          ))}
          {shownReviews.map((r) => (
            <button key={r.id} className="chip" onClick={(e) => (e.stopPropagation(), onReview(r.id))} title={r.title}>
              review {r.id}
            </button>
          ))}
          {hidden > 0 && (
            <button className="chip" onClick={(e) => (e.stopPropagation(), setAllLinks(true))}>
              +{hidden} more
            </button>
          )}
          {allLinks && s.reviews.length + s.proposals.length > LINKS_SHOWN && (
            <button className="chip" onClick={(e) => (e.stopPropagation(), setAllLinks(false))}>
              show less
            </button>
          )}
          {s.ferretJob && (
            <button className="chip" onClick={(e) => (e.stopPropagation(), onJob())}>
              job {s.ferretJob.id}
            </button>
          )}
        </div>
      )}
      {s.children.length > 0 && (
        <ul className="agents-children">
          {s.children.map((c) => (
            <Child key={c.key} c={c} now={now} />
          ))}
        </ul>
      )}
    </li>
  );
}

export function AgentsDrawer(props: {
  sessions: AgentSessionView[];
  hasEvents: boolean;
  onSeen: (id: string) => void;
  onClearEnded: () => void;
  onReview: (id: string) => void;
  onProposal: (id: string) => void;
  onJob: () => void;
}) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => setNow(Date.now()), [props.sessions]);
  const live = props.sessions.filter((s) => s.status !== "ended");
  const ended = props.sessions.filter((s) => s.status === "ended");
  const row = (s: AgentSessionView) => (
    <Session key={s.sessionId} s={s} now={now} onSeen={props.onSeen} onReview={props.onReview} onProposal={props.onProposal} onJob={props.onJob} />
  );
  return (
    <aside className="agents-drawer" aria-label="Agents">
      {!props.hasEvents && (
        <p className="agents-empty">No hook events yet. Click Update Claude in the header, then restart your chats.</p>
      )}
      <ul className="agents-list">{live.map(row)}</ul>
      {ended.length > 0 && (
        <details className="agents-ended">
          <summary>
            Ended ({ended.length})
            <button className="btn agents-clear" onClick={(e) => (e.preventDefault(), props.onClearEnded())}>
              Clear ended
            </button>
          </summary>
          <ul className="agents-list">{ended.map(row)}</ul>
        </details>
      )}
    </aside>
  );
}
