// Badger HTTP: the hook receiver Claude Code POSTs to, and the agents list the UI reads.
import express from "express";
import type { AgentStore, AgentsJoin } from "./agent-store";
import { normalizeHookEvent } from "./normalize";

export function mountAgentsRoutes(app: express.Express, deps: { agents: AgentStore; join: AgentsJoin; log?: (m: string) => void }): void {
  const { agents, join } = deps;
  // Own parser and limit (a Write's tool_input can be big). Mounted before the /api router, whose 1 MB parser would
  // otherwise answer 413. Whatever arrives, Claude gets 200 {} at once: it must never wait on Ferret.
  app.post(
    "/api/hooks",
    express.json({ limit: "2mb", type: () => true }),
    (req: express.Request, res: express.Response) => {
      // Claude Code sends no Origin; a browser always does on a cross-origin POST. A web page must not be able to
      // fill Badger with fake sessions (the parser accepts any content type, so CORS preflight doesn't stop it).
      if (req.headers.origin) return res.status(403).json({});
      res.json({});
      const v = Number(req.query.v);
      const body: unknown = req.body;
      setImmediate(() => {
        try {
          const e = normalizeHookEvent(body, { v: Number.isFinite(v) ? v : undefined });
          if (e) agents.apply(e);
        } catch (err) {
          deps.log?.(`Agents: hook event failed: ${(err as Error).message}`);
        }
      });
    },
    ((_err, _req, res, _next) => {
      res.json({}); // unparsable or oversized: ignored
    }) as express.ErrorRequestHandler,
  );

  app.get("/api/agents", (_req, res) => {
    res.json({ sessions: agents.views(join) });
  });
  app.post("/api/agents/:sessionId/seen", (req, res) => {
    if (!agents.markSeen(req.params.sessionId)) return res.status(404).json({ error: "No such session" });
    res.json({ ok: true });
  });
  app.delete("/api/agents/ended", (_req, res) => {
    res.json({ removed: agents.clearEnded() });
  });
}
