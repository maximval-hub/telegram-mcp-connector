// Bitrix24 relay: Computer calls /api/bitrix/<method> with ASSISTANT_API_TOKEN,
// the server forwards to the incoming webhook stored in BITRIX_WEBHOOK_URL.
// The webhook secret lives only in Render env vars and never leaves the server.
import type { Express, Request, Response, NextFunction } from "express";

export const BITRIX_SCOPES = ["im", "imbot", "crm", "tasks", "task", "user", "department", "calendar", "disk", "profile"];
const METHOD_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+){0,6}$/i;
const READ_SUFFIX = /^(get|list|search|fields|counters|current|getlist|getfields)$/i;
const MAX_RESPONSE = 8 * 1024 * 1024;

export function bitrixConfig(env: NodeJS.ProcessEnv) {
  const raw = (env.BITRIX_WEBHOOK_URL || "").trim();
  if (!raw) return null;
  const url = new URL(raw);
  if (url.protocol !== "https:" || !/^\/rest\/\d+\/[A-Za-z0-9]+\/?$/.test(url.pathname))
    throw Error("BITRIX_WEBHOOK_URL must look like https://<portal>/rest/<user>/<code>/");
  return { base: url.origin + url.pathname.replace(/\/?$/, "/"), writeEnabled: env.BITRIX_WRITE_ENABLED === "true" };
}

export function classifyMethod(method: string): "read" | "write" | "denied" {
  if (!METHOD_RE.test(method)) return "denied";
  const parts = method.toLowerCase().split(".");
  if (!BITRIX_SCOPES.includes(parts[0])) return "denied";
  if (method.toLowerCase() === "profile") return "read";
  return READ_SUFFIX.test(parts[parts.length - 1]) ? "read" : "write";
}

type Auth = (req: Request, res: Response, next: NextFunction) => void;
export function setupBitrix(app: Express, env: NodeJS.ProcessEnv, auth: Auth, fetchImpl: typeof fetch = fetch) {
  let cfg: ReturnType<typeof bitrixConfig> = null, cfgError = false;
  try { cfg = bitrixConfig(env); } catch { cfgError = true; }

  app.get("/api/bitrix/status", auth, (_req, res) =>
    res.json({ configured: !!cfg, configError: cfgError, writeEnabled: !!cfg?.writeEnabled, scopes: BITRIX_SCOPES }));

  app.post("/api/bitrix/call/:method", auth, async (req, res) => {
    if (!cfg) return res.status(503).json({ error: cfgError ? "BITRIX_CONFIG_INVALID" : "BITRIX_NOT_CONFIGURED" });
    const method = String(req.params.method || "");
    const kind = classifyMethod(method);
    if (kind === "denied") return res.status(403).json({ error: "METHOD_NOT_ALLOWED" });
    if (kind === "write" && !cfg.writeEnabled) return res.status(403).json({ error: "BITRIX_WRITE_DISABLED" });
    const body = req.body && typeof req.body === "object" ? req.body : {};
    try {
      const r = await fetchImpl(`${cfg.base}${method}.json`, {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body), signal: AbortSignal.timeout(20_000), redirect: "error",
      });
      const text = await r.text();
      if (text.length > MAX_RESPONSE) return res.status(502).json({ error: "RESPONSE_TOO_LARGE" });
      let data: unknown;
      try { data = JSON.parse(text); } catch { return res.status(502).json({ error: "INVALID_RESPONSE", status: r.status }); }
      return res.status(r.ok ? 200 : r.status >= 500 ? 502 : r.status).json(data);
    } catch {
      // Never echo the webhook URL or raw network errors.
      return res.status(502).json({ error: "BITRIX_UNREACHABLE" });
    }
  });
}
