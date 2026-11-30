// Trustea API proxy — runs on 127.0.0.1:3010 behind nginx (port 9007).
// Holds GROQ_API_KEY / ANTHROPIC_API_KEY and MEMWAL_PRIVATE_KEY so the
// Walrus-hosted frontend never sees them. Prefers Groq (faster + free).

import http from "node:http";
import { translateRule } from "./rule-translator.ts";
import { translateRuleGroq } from "./groq-translator.mjs";
import { translateTrustGroq } from "./groq-trust.mjs";
import { MemWal } from "@mysten-incubation/memwal";

const PORT = Number(process.env.PORT || 3010);
const GROQ_KEY = process.env.GROQ_API_KEY;
const GROQ_MODEL = process.env.GROQ_MODEL || "llama-3.3-70b-versatile";
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY;
const MEMWAL_KEY = process.env.MEMWAL_PRIVATE_KEY;
const MEMWAL_ACCOUNT = process.env.MEMWAL_ACCOUNT_ID;
const MEMWAL_URL =
  process.env.MEMWAL_SERVER_URL || "https://relayer-staging.memory.walrus.xyz";

const NAMESPACES = ["trustea-decisions", "trustea-events", "trustea:agent-test"];

function corsHeaders(origin) {
  // Permissive — Walrus portals, cloudflared tunnels, vercel previews, localhost
  const ok = !origin || /\.(wal\.app|trycloudflare\.com|vercel\.app)$/.test(
    new URL(origin).hostname,
  ) || /^https?:\/\/(localhost|127\.0\.0\.1)/.test(origin);
  return {
    "Access-Control-Allow-Origin": ok && origin ? origin : "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
  };
}

function json(res, status, body, origin) {
  res.writeHead(status, { "Content-Type": "application/json", ...corsHeaders(origin) });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { return {}; }
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;

  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders(origin));
    return res.end();
  }

  // Health
  if (req.url === "/health") {
    return json(
      res,
      200,
      {
        ok: true,
        has_groq: !!GROQ_KEY,
        has_anthropic: !!ANTHROPIC_KEY,
        has_memwal: !!(MEMWAL_KEY && MEMWAL_ACCOUNT),
        translator: GROQ_KEY ? `groq:${GROQ_MODEL}` : ANTHROPIC_KEY ? "anthropic" : "none",
      },
      origin,
    );
  }

  // Translate — prefer Groq (faster + cheaper), fall back to Anthropic
  if (req.method === "POST" && req.url === "/translate-rule") {
    const body = await readBody(req);
    const rule = typeof body?.rule === "string" ? body.rule.trim() : "";
    if (!rule) return json(res, 400, { error: "Missing rule" }, origin);
    if (!GROQ_KEY && !ANTHROPIC_KEY) {
      return json(res, 503, { error: "Translator unavailable" }, origin);
    }
    try {
      const result = GROQ_KEY
        ? await translateRuleGroq(rule, GROQ_KEY, GROQ_MODEL)
        : await translateRule(rule, ANTHROPIC_KEY);
      return json(res, 200, result, origin);
    } catch (e) {
      console.error("[translate]", e);
      return json(res, 500, { error: "Translate failed", details: String(e) }, origin);
    }
  }

  // Translate-trust — free-form English → full trust spec
  if (req.method === "POST" && req.url === "/translate-trust") {
    const body = await readBody(req);
    const text = typeof body?.text === "string" ? body.text.trim() : "";
    if (!text) return json(res, 400, { error: "Missing text" }, origin);
    if (!GROQ_KEY) return json(res, 503, { error: "Trust translator unavailable" }, origin);
    try {
      const result = await translateTrustGroq(text, GROQ_KEY, GROQ_MODEL);
      return json(res, 200, result, origin);
    } catch (e) {
      console.error("[translate-trust]", e);
      return json(res, 500, { error: "Translate-trust failed", details: String(e) }, origin);
    }
  }

  // Memories
  if (req.method === "POST" && req.url === "/memories") {
    if (!MEMWAL_KEY || !MEMWAL_ACCOUNT) {
      return json(res, 200, { demo: true, memories: [] }, origin);
    }
    const { query = "trust decisions", limit = 8, trustIds = [] } = await readBody(req);
    // Privacy gate: caller MUST supply at least one trust ID. We then return only
    // memories whose text mentions one of those IDs. This is a v1 filter at the
    // gateway — v2 will Seal-encrypt memories per trust so even the gateway can't
    // see plaintext.
    const allowedIds = Array.isArray(trustIds)
      ? trustIds.filter((s) => typeof s === "string" && /^0x[0-9a-fA-F]+$/.test(s))
      : [];
    if (allowedIds.length === 0) {
      return json(res, 200, { demo: true, memories: [] }, origin);
    }
    try {
      const client = MemWal.create({
        key: MEMWAL_KEY,
        accountId: MEMWAL_ACCOUNT,
        serverUrl: MEMWAL_URL,
        namespace: NAMESPACES[0],
      });
      // Pull a wider window so the trust-id filter has material to work with.
      const fetchLimit = Math.max(limit * 5, 30);
      const results = await Promise.allSettled(
        NAMESPACES.map((ns) =>
          client.recall({ query, limit: fetchLimit, namespace: ns, maxDistance: 0.8 }),
        ),
      );
      const all = results.flatMap((r, i) =>
        r.status === "fulfilled"
          ? r.value.results.map((m) => ({
              namespace: NAMESPACES[i],
              text: m.text,
              distance: m.distance,
            }))
          : [],
      );
      // Match by short prefix (first 10 hex chars after 0x) — agents log both full
      // and abbreviated IDs in memory text. Case-insensitive.
      const prefixes = allowedIds.map((id) => id.slice(0, 12).toLowerCase());
      const filtered = all.filter((m) => {
        const text = m.text.toLowerCase();
        return prefixes.some((p) => text.includes(p));
      });
      filtered.sort((a, b) => a.distance - b.distance);
      return json(
        res,
        200,
        { demo: false, memories: filtered.slice(0, limit), totalSeen: all.length },
        origin,
      );
    } catch (e) {
      console.error("[memories]", e);
      return json(res, 200, { demo: true, memories: [], error: String(e) }, origin);
    }
  }

  json(res, 404, { error: "Not found" }, origin);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Trustea proxy listening on 127.0.0.1:${PORT}`);
});
