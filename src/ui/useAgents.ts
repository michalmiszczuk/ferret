// Badger strip state: the agents list (refetched on agents-changed, which App forwards), and whether the drawer is open.
import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentSessionView } from "../shared/agents";
import { clearEndedAgents, fetchAgents, markAgentSeen } from "./api";

const OPEN_KEY = "ferret.agentsPanel.open";
const REFETCH_DEBOUNCE_MS = 250;

function readOpen(): boolean {
  try {
    return localStorage.getItem(OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

export interface AgentsPanel {
  sessions: AgentSessionView[];
  open: boolean;
  setOpen(o: boolean): void;
  toggle(): void;
  seen(sessionId: string): void;
  clearEnded(): void;
  /** Any hook event ever reached Ferret (an "unknown" row alone doesn't count): drives the empty state. */
  hasEvents: boolean;
  /** App calls this on the SSE agents-changed event. */
  onChanged(): void;
}

export function useAgents(): AgentsPanel {
  const [sessions, setSessions] = useState<AgentSessionView[]>([]);
  const [open, setOpenState] = useState(readOpen);
  const timer = useRef<ReturnType<typeof setTimeout>>();

  const load = useCallback(() => {
    fetchAgents()
      .then(setSessions)
      .catch(() => {});
  }, []);

  useEffect(() => {
    load();
    return () => clearTimeout(timer.current);
  }, [load]);

  const onChanged = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(load, REFETCH_DEBOUNCE_MS);
  }, [load]);

  const setOpen = useCallback((o: boolean) => {
    setOpenState(o);
    try {
      localStorage.setItem(OPEN_KEY, o ? "1" : "0");
    } catch {
      // private window / blocked storage: state just isn't remembered
    }
  }, []);
  const toggle = useCallback(() => setOpen(!open), [open, setOpen]);

  const seen = useCallback(
    (sessionId: string) => {
      setSessions((list) => list.map((s) => (s.sessionId === sessionId ? { ...s, unseen: false } : s)));
      markAgentSeen(sessionId).catch(() => load());
    },
    [load],
  );
  const clearEnded = useCallback(() => {
    clearEndedAgents().then(load).catch(() => {});
  }, [load]);

  // g toggles, Esc closes only while open (otherwise Esc keeps its existing meanings).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "g") {
        e.preventDefault();
        setOpen(!open);
      } else if (e.key === "Escape" && open) {
        e.stopImmediatePropagation();
        setOpen(false);
      }
    };
    // Capture phase, so Esc closes the drawer before other Esc handlers act on it.
    addEventListener("keydown", onKey, true);
    return () => removeEventListener("keydown", onKey, true);
  }, [open, setOpen]);

  return { sessions, open, setOpen, toggle, seen, clearEnded, hasEvents: sessions.some((s) => s.status !== "unknown"), onChanged };
}
