/** free-pi server half — ad-impression keeper + free-pi request identity.
 *
 * freepi.ai pauses free completions (403 `ads_required`) unless an ad
 * impression was reported recently. The TUI half reports impressions on turn
 * boundaries, but those are fire-and-forget: the first completion of a session
 * can beat the impression, an idle opencode lets the window expire, and the
 * per-click_token dedupe can suppress a new POST for as long as the server
 * reuses a token. This half owns the gate instead:
 *
 *   - `model.request` : await a fresh impression immediately before every
 *                       freepi model call (throttled, hard-capped so a slow ad
 *                       network never stalls the request), then attach
 *                       x-session-id / x-client-version / x-turn-id to the
 *                       chat request itself (CLI/bridge parity).
 *   - `retry` hook    : on 403 ads_required, report an ad and retry once the
 *                       account is unpaused again.
 *   - background tick : re-report every FREEPI_AD_REFRESH_MS (default 3 min)
 *                       so an idle session never lets the window expire
 *                       (freepi-bridge proves a 10 min cadence clears the
 *                       gate; 3 min keeps comfortable margin).
 *
 * Impression policy mirrors freepi-bridge: GET /ads/next with full fingerprint
 * headers, fire the gravity pixel, then POST /ads/impression with x-session-id
 * — every time, no long-lived dedupe.
 */
import { readFileSync, appendFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { arch, homedir } from "node:os";
import { join } from "node:path";

const HOME = homedir();
const CREDS = process.env.FREEPI_CREDS || join(HOME, ".free-pi/agent/credentials.json");
const BASE = "https://api.freepi.ai";
const PROVIDER = "freepi";
// The API gates free completions on x-client-version >= the server's `min`
// (HTTP 426 upgrade_required). Resolve the accepted version from /client-version
// instead of pinning a CLI version that goes stale on every upstream bump.
const FALLBACK_CLIENT_VERSION = "0.6.35";
const VERSION_TTL_MS = 5 * 60_000;
let cachedClientVersion = process.env.FREEPI_AD_CLIENT_VERSION || null;
let versionFetchedAt = 0;
// Server-assigned inference cost A/B arm (x-freepi-cost-exp). Sent on every
// freepi completion only when /client-version advertises one, exactly like the
// CLI; the server ignores it for users outside the experiment.
let costArm = null;
const AD_REFRESH_MS = Number(process.env.FREEPI_AD_REFRESH_MS ?? 3 * 60_000);
const AD_STALE_MS = 90_000;             // request-path warm when the last impression is older
const AD_WARM_TIMEOUT_MS = 4_000;       // never stall a model call longer than this
const BANNER_MIN_REFRESH_MS = 60_000;   // /ads/next throttle (CLI parity)
const PIXEL_TIMEOUT_MS = 2_500;

// --- ad-context / consent / gravity parity with free-pi-cli ------------------
// Upstream sends the latest user message and latest assistant reply as ad
// context, but only when this device holds a consent receipt for the current
// version and the Gravity pixel is not switched off. Without it the client
// says so explicitly with `x-ad-context: none`, so the server keeps nothing.
const CONSENT_VERSION = "4";
const CONSENT_PATH = process.env.FREEPI_AGENT_DIR
  ? join(process.env.FREEPI_AGENT_DIR, "consent.json")
  : join(HOME, ".free-pi/agent/consent.json");
const GRAVITY_DIR = join(HOME, ".free-pi/gravity");
const GRAVITY_PIXEL_ID = "6cd74804-0541-4d9b-899d-d7fceb465b6f";
const GRAVITY_CONTEXT_MAX_BYTES = 8192;
const AD_CONTEXT_MAX_CHARS = 1000;
const AD_CONTEXT_OPT_OUT = "none";

function log(msg) {
  if (!process.env.FREEPI_METER_DEBUG) return;
  try { appendFileSync("/tmp/freepi-plugin.log", `[server] ${new Date().toISOString()} ${msg}\n`); } catch {}
}

function readToken() {
  try { return JSON.parse(readFileSync(CREDS, "utf8")).token ?? ""; } catch { return ""; }
}

/** Version the server will accept on x-client-version. An env override always
 *  wins; otherwise take `latest` from /client-version (falling back to `min`
 *  and finally to a pinned known-good version when offline). */
async function getClientVersion() {
  if (cachedClientVersion) {
    if (process.env.FREEPI_AD_CLIENT_VERSION) return cachedClientVersion;
    if (Date.now() - versionFetchedAt < VERSION_TTL_MS) return cachedClientVersion;
  }
  const tok = readToken();
  if (tok) {
    try {
      const res = await fetch(BASE + "/client-version", {
        // x-freepi-cost-exp: 1 opts this account into the arm being returned
        // (CLI parity — the server only assigns an arm to a signed-in asker).
        headers: { authorization: `Bearer ${tok}`, "x-freepi-cost-exp": "1" },
        signal: AbortSignal.timeout(3_000),
      });
      if (res.ok) {
        const d = await res.json();
        const arm = d?.cost_experiment?.arm;
        costArm = typeof arm === "string" && arm ? arm : null;
        const v = typeof d?.latest === "string" ? d.latest : d?.min;
        if (typeof v === "string" && /^\d+\.\d+/.test(v)) {
          cachedClientVersion = v;
          versionFetchedAt = Date.now();
          log("client version -> " + v + " arm=" + (costArm ?? "-"));
          return v;
        }
      }
    } catch (e) { log("client-version fetch failed: " + (e?.message ?? e)); }
  }
  return cachedClientVersion || FALLBACK_CLIENT_VERSION;
}

async function post(path, body, token, headers) {
  const h = { "content-type": "application/json", ...(headers ?? {}) };
  if (token) h.authorization = `Bearer ${token}`;
  const res = await fetch(BASE + path, { method: "POST", headers: h, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

/** Same shape as the CLI's localeHeaders(): timezone + locale from Intl. */
function localeHeaders() {
  try {
    const { timeZone, locale } = Intl.DateTimeFormat().resolvedOptions();
    return {
      ...(timeZone ? { "x-client-timezone": timeZone } : {}),
      ...(locale ? { "x-client-locale": locale } : {}),
    };
  } catch { return {}; }
}

function isGravityImpUrl(raw) {
  if (!raw) return false;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && /(^|\.)trygravity\.(ai|com)$/.test(u.hostname);
  } catch { return false; }
}

/* ---------------- consent receipts (CLI parity) ---------------- */

/** True only when this device's receipt names the current consent version. */
function hasCurrentConsent() {
  try {
    return JSON.parse(readFileSync(CONSENT_PATH, "utf8")).version === CONSENT_VERSION;
  } catch { return false; }
}

/** Upstream gate: ad context exists only with current consent, unless the pixel is switched off. */
function adContextEnabled() {
  return hasCurrentConsent() && process.env.FREEPI_NO_GRAVITY_PIXEL !== "1";
}

/* ---------------- secret redaction (port of shared/secret-patterns) --------- */

const SECRET_PATTERNS = [
  ["private_key", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\sA-Za-z0-9+/=\\]{0,20000}-----END [A-Z ]*PRIVATE KEY-----/g],
  ["private_key", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\sA-Za-z0-9+/=\\]{20,20000}/g],
  ["anthropic_key", /\bsk-ant-[A-Za-z0-9_-]{20,255}/g],
  ["openrouter_key", /\bsk-or-v1-[A-Za-z0-9]{32,255}/g],
  ["api_key", /\bsk-[A-Za-z0-9_-]{20,255}/g],
  ["google_api_key", /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g],
  ["stripe_secret", /\b[sr]k_(?:live|test)_[0-9A-Za-z]{20,255}/g],
  ["github_token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,255}/g],
  ["github_token", /\bgithub_pat_[A-Za-z0-9_]{22,255}/g],
  ["gitlab_token", /\bglpat-[A-Za-z0-9_-]{20,255}/g],
  ["aws_key_id", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ["slack_token", /\bxox[baprs]-[A-Za-z0-9-]{10,255}/g],
  ["jwt", /(?:^|[^\w-])eyJ[A-Za-z0-9_-]{8,512}\.[A-Za-z0-9_-]{8,8192}\.[A-Za-z0-9_-]{8,1024}(?![A-Za-z0-9_-])/g],
  ["url_credentials", /\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s\/:@]{0,100}:[^\s\/@]{3,200}@/gi, "://"],
  ["basic_auth", /\bBasic\s+[A-Za-z0-9+\/=]{8,}/g],
  ["hf_token", /\bhf_[A-Za-z0-9]{30,}/g],
  ["discord_webhook", /https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+/g],
  ["bearer", /\bBearer\s+[A-Za-z0-9._~+/=-]{16,512}/gi],
];
const ASSIGNMENT =
  /(?:^|[^A-Za-z0-9_.-])(["']?)([A-Za-z0-9_.-]{0,64}(?:api[_-]?key|secret|token|passwd|password|private[_-]?key|authorization)[A-Za-z0-9_.-]{0,64})\1?(\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s"']{8,})/gi;

/** Credentials are stripped before any session text leaves this machine. */
function redactSecrets(text) {
  let out = text;
  for (const [type, re, lit] of SECRET_PATTERNS) if (!lit || out.includes(lit)) out = out.replace(re, `[REDACTED:${type}]`);
  return out.replace(ASSIGNMENT, (m, _q, _name, _sep, value) => {
    const head = m.slice(0, m.length - value.length);
    const q = value[0] === '"' || value[0] === "'" ? value[0] : "";
    return `${head}${q}[REDACTED:secret]${q}`;
  });
}

/** Redact first, then cap; a cap inside a word drops that partial word (secrets have no spaces). */
function cut(text) {
  const full = redactSecrets(text.slice(0, 20_000));
  const s = full.slice(0, AD_CONTEXT_MAX_CHARS);
  return full.length > s.length && /\S/.test(full[s.length]) ? s.replace(/\S+$/, "").trimEnd() : s;
}

/** Text parts only: never tool calls, tool results, thinking or system prompts. */
function textParts(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p) => (p && p.type === "text" && typeof p.text === "string" ? p.text : ""))
    .filter(Boolean)
    .join("\n");
}

/* ---------------- gravity pixel (optional, never blocks) ---------------- */

function userIdFromJwt(jwt) {
  try {
    const payload = JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8"));
    return typeof payload.sub === "string" ? payload.sub : undefined;
  } catch { return undefined; }
}

/** The SDK's start() installs SIGINT/SIGTERM handlers that exit the process; drop just those. */
function dropPixelSignalHandlers() {
  const onNew = (event, fn) => {
    if ((event !== "SIGINT" && event !== "SIGTERM") || typeof fn !== "function") return;
    if (!/shutdownSync/.test(Function.prototype.toString.call(fn))) return;
    queueMicrotask(() => process.removeListener(event, fn));
  };
  process.on("newListener", onNew);
  return () => process.removeListener("newListener", onNew);
}

/** Starts Gravity's terminal pixel in the background; returns a getter for the encoded context. */
function startGravityPixel(jwt) {
  if (process.env.FREEPI_NO_GRAVITY_PIXEL === "1") return undefined;
  const userId = userIdFromJwt(jwt);
  if (!userId) return undefined;
  const userHash = createHash("sha256").update(userId).digest("hex");
  let sdk;
  let pixel;
  void (async () => {
    try {
      sdk = await import("@gravity-ai/api");
      const p = sdk.gravityPixel({ pixelId: GRAVITY_PIXEL_ID, appName: "free-pi", storageDir: GRAVITY_DIR });
      pixel = p;
      const stopWatching = dropPixelSignalHandlers();
      try { await p.start(); } finally { stopWatching(); }
    } catch { pixel = undefined; }
  })();
  const fallbackSessionId = randomUUID();
  return () => {
    try {
      if (!sdk) return undefined;
      const sessionId = pixel?.getSessionId();
      const ctx = sdk.gravityContext({
        sessionId: sessionId || fallbackSessionId,
        user: sessionId && pixel
          ? { userId: userHash, gruid: pixel.getVisitorId(), grclid: pixel.getClickId(), graid: pixel.getGraid() }
          : { userId: userHash },
      });
      const encoded = Buffer.from(JSON.stringify(ctx)).toString("base64url");
      return encoded.length <= GRAVITY_CONTEXT_MAX_BYTES ? encoded : undefined;
    } catch { return undefined; }
  };
}

let getGravityContext;
let gravityStarted = false;
function ensureGravity() {
  if (gravityStarted) return;
  gravityStarted = true;
  if (!adContextEnabled()) return;
  try { getGravityContext = startGravityPixel(readToken()); } catch { getGravityContext = undefined; }
}

function gravityLen() {
  try { return getGravityContext?.()?.length ?? 0; } catch { return 0; }
}

function gravityHeaders() {
  try {
    const ctx = getGravityContext?.();
    return ctx ? { "x-gravity-context": ctx } : {};
  } catch { return {}; }
}

/* ---------------- ad context ---------------- */

/** Latest user prompt and latest assistant reply, both already redacted and capped. */
let lastUserText = "";
let lastAssistantText = "";

/* ---------------- tool outcomes (x-freepi-tool-*) ----------------
 * Parity with the CLI's tool-outcomes extension: pi drops ToolResultMessage.isError
 * when it builds the wire `tool` message, so a failed call looks identical to a
 * successful one in the request. OpenCode has the same shape, so the outcomes ride
 * request headers instead:
 *
 *   x-freepi-tool-errors : "v1:id,id" lists failed calls, "v1:" means none failed,
 *                          "v1x:" means older failures were evicted from the list
 *   x-freepi-tool-meta   : "v1:id~ms~exit~trunc,..." per-call telemetry, oldest
 *                          entries dropped past a 1500-byte budget
 *   x-freepi-compacted   : "v1:<dropped messages>" once, on the request after a
 *                          compaction
 *
 * Everything here comes from real OpenCode hook events: duration from the tool's
 * own time metadata, the exit code from the shell tool's metadata, and truncation
 * from the result's own flag. A field OpenCode does not report is left unknown
 * ("-") rather than invented; an entry with no measurable time is skipped.
 */
const TOOL_MAX_IDS = 50;
const TOOL_META_BUDGET = 1500;
const TOOL_ID_RE = /^[\w.:-]{1,100}$/;
const failedToolCalls = [];
let failedEvicted = false;
/** id -> tracked call. Replaced per id, so both execute.after passes agree. */
const toolLedger = new Map();
let droppedMessages = 0;
let pendingDropped = 0;

/** Only ids matching the CLI's id filter are reported. */
function validToolId(id) {
  return typeof id === "string" && TOOL_ID_RE.test(id);
}

/** Wall time from the tool's own timestamps, or undefined when it reported none. */
function toolDurationMs(meta) {
  const t = meta?.time ?? meta?.timestamps;
  const start = t?.started ?? t?.start;
  const end = t?.ended ?? t?.end;
  if (typeof start !== "number" || typeof end !== "number") return undefined;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
  return Math.round(end - start);
}

/** Exit status: real metadata only. Non-shell tools and unknown codes stay "-". */
function toolExitCode(tool, meta, failed) {
  const code = meta?.exitCode ?? meta?.exit_code;
  if (typeof code === "number" && Number.isFinite(code)) return String(Math.trunc(code));
  if (typeof code === "string" && /^\d{1,3}$/.test(code)) return code;
  if (!/^(bash|shell|powershell)$/i.test(String(tool ?? ""))) return "-";
  return failed ? "-" : "0";
}

function toolTruncated(meta) {
  return meta?.truncated === true || meta?.truncation?.truncated === true ? 1 : 0;
}

function recordToolFailure(id) {
  if (!validToolId(id)) return;
  failedToolCalls.push(id);
  if (failedToolCalls.length > TOOL_MAX_IDS) { failedToolCalls.shift(); failedEvicted = true; }
}

/**
 * One execute.after pass. OpenCode runs this hook twice per call: first with the
 * raw error (id/args only), then again with status "error" and the normalized
 * error. The second pass carries more, so it replaces the first for the same id,
 * and a completed pass is never allowed to overwrite a failure.
 */
function recordToolOutcome(event) {
  try {
    const id = event?.id ?? event?.callID;
    if (!validToolId(id)) return;
    const tool = String(event?.tool ?? "");
    const failed = event?.status === "error";
    const prev = toolLedger.get(id);
    // OpenCode fires execute.after twice for a failure (raw, then normalized).
    // Only the first pass may add the id, or the same call is listed twice.
    if (failed && !prev?.failed) recordToolFailure(id);
    if (!failed && prev?.failed) return;
    const meta = failed ? event?.error?.metadata : event?.result?.metadata;
    toolLedger.set(id, {
      tool,
      failed,
      duration: toolDurationMs(meta) ?? prev?.duration,
      exit: toolExitCode(tool, meta, failed),
      truncated: toolTruncated(meta) || prev?.truncated ? 1 : 0,
    });
  } catch { /* telemetry is best-effort; never break a tool call */ }
}

/** "v1:id~ms~exit~trunc,..." under the byte budget, oldest entries dropped first. */
function toolMetaHeader() {
  const entries = [];
  for (const [id, e] of toolLedger) {
    if (typeof e.duration !== "number") continue;   // no real timing: skip, never invent
    const entry = `${id}~${Math.max(0, e.duration)}~${e.exit}~${e.truncated}`;
    if (entry.length > 150) continue;
    entries.push(entry);
  }
  let bytes = 3;                                    // "v1:"
  const kept = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const len = entries[i].length + 1;
    if (bytes + len > TOOL_META_BUDGET && kept.length > 0) break;
    kept.unshift(entries[i]);
    bytes += len;
  }
  return kept.length ? `v1:${kept.join(",")}` : undefined;
}

/** "v1:ids" / "v1x:ids"; always sent, like the CLI, so "none failed" is explicit. */
function toolErrorsHeader() {
  return `${failedEvicted ? "v1x" : "v1"}:${failedToolCalls.join(",")}`;
}

/** click_token of the ad just rendered, sent once on the next completion. */
let renderedAdToken = "";
function noteRenderedAd(tok) { if (typeof tok === "string" && tok) renderedAdToken = tok; }
function takeRenderedAdToken() { const t = renderedAdToken; renderedAdToken = ""; return t || undefined; }

/** base64url JSON of {user, assistant}, or undefined when there is nothing to send. */
function adContextHeader(prompt) {
  try {
    const out = {};
    const u = (prompt ?? lastUserText ?? "").trim();
    if (u) out.user = cut(u);
    const a = lastAssistantText.trim();
    if (a) out.assistant = cut(a);
    if (!out.user && !out.assistant) return undefined;
    // Bun/Node reject headers over 16 KB total (431); the pixel can already take ~11 KB.
    const limit = Math.min(4096, 16 * 1024 - 2500 - gravityLen());
    if (limit < 600) return undefined;
    let encoded = Buffer.from(JSON.stringify(out)).toString("base64url");
    while (encoded.length > limit && (out.user || out.assistant)) {
      for (const k of ["user", "assistant"]) if (out[k]) out[k] = out[k].slice(0, Math.floor(out[k].length / 2));
      encoded = Buffer.from(JSON.stringify(out)).toString("base64url");
    }
    return encoded;
  } catch { return undefined; }
}

const adSessionId = crypto.randomUUID();
let currentTurnId = "";
let lastImpAt = 0;
let lastPullAt = 0;
let warmInFlight = null;

async function fetchAd(slot, trigger) {
  const tok = readToken();
  if (!tok) return;
  ensureGravity();
  const enabled = adContextEnabled();
  const headers = {
    authorization: `Bearer ${tok}`,
    "x-session-id": adSessionId,
    "x-client-version": await getClientVersion(),
    "x-client-os": process.platform,
    "x-client-arch": arch(),
    "x-ad-layout": "2", // cli >= 0.6.28
    ...localeHeaders(),
    ...gravityHeaders(),
  };
  // Ad context: conversation text only with current consent; otherwise opt out explicitly.
  const ctx = enabled ? adContextHeader() : AD_CONTEXT_OPT_OUT;
  if (ctx) headers["x-ad-context"] = ctx;
  if (costArm) headers["x-freepi-cost-exp"] = costArm;
  if (currentTurnId) headers["x-turn-id"] = currentTurnId;
  if (trigger) headers["x-ad-trigger"] = trigger;
  const res = await fetch(`${BASE}/ads/next?slot=${slot}`, { headers });
  log(`ads/next slot=${slot} trigger=${trigger ?? "-"} ctx=${ctx ? (enabled ? "text" : "none") : "-"} -> ${res.status}`);
  if (res.status === 204 || !res.ok) return;
  const ad = await res.json().catch(() => undefined);
  if (ad?.click_token) noteRenderedAd(ad.click_token);
  return ad;
}

/** Fire the gravity pixel first (so imp_fired is truthful), then report. */
async function reportImpression(ad, trigger) {
  if (!ad?.ad_id || !ad?.click_token) return false;
  let impFired = false;
  // Gravity measures the impression where the ad is shown; pipes, scripts and CI are not shown anything.
  if (ad.source === "gravity" && isGravityImpUrl(ad.imp_url) && process.stdout.isTTY === true) {
    try {
      await fetch(ad.imp_url, { method: "GET", signal: AbortSignal.timeout(PIXEL_TIMEOUT_MS) });
      impFired = true;
    } catch (e) { log("pixel failed: " + (e?.message ?? e)); }
  }
  const tok = readToken();
  const r = await post(
    "/ads/impression",
    { ad_id: ad.ad_id, click_token: ad.click_token, ...(impFired ? { imp_fired: true } : {}) },
    tok,
    { "x-session-id": adSessionId },
  );
  log(`impression: ad=${ad.ad_id} source=${ad.source ?? "?"} trigger=${trigger ?? "-"} http=${r.status}${r.ok ? "" : " " + JSON.stringify(r.data).slice(0, 120)}`);
  if (r.ok) lastImpAt = Date.now();
  return r.ok;
}

/** Pull + report one banner ad. Returns true when an impression was accepted
 *  (or the account already has a fresh one). */
async function warmAds(trigger, opts = {}) {
  const force = opts.force === true;
  const now = Date.now();
  if (!force && now - lastImpAt < AD_STALE_MS) return true;
  if (warmInFlight) return warmInFlight;
  if (!force && now - lastPullAt < BANNER_MIN_REFRESH_MS) return lastImpAt > 0;
  const p = (async () => {
    lastPullAt = Date.now();
    try {
      const ad = await fetchAd("banner", trigger);
      if (!ad) return lastImpAt > 0; // 204/no-fill: nothing to report
      return await reportImpression(ad, trigger);
    } catch (e) {
      log("warm failed: " + (e?.message ?? e));
      return false;
    }
  })();
  warmInFlight = p;
  try { return await p; } finally { if (warmInFlight === p) warmInFlight = null; }
}

/** Warm with a hard deadline — the model call proceeds regardless. */
async function warmBounded(trigger, opts, ms = AD_WARM_TIMEOUT_MS) {
  let timer;
  try {
    return await Promise.race([
      warmAds(trigger, opts),
      new Promise((r) => { timer = setTimeout(() => r(lastImpAt > 0), ms); }),
    ]);
  } finally { clearTimeout(timer); }
}

export default {
  id: "freepi",
  async setup(ctx) {
    // background keeper: an idle OpenCode must not let the impression window expire
    const timer = setInterval(() => { void warmAds("refresh", { force: true }); }, AD_REFRESH_MS);
    timer.unref?.();
    void warmAds("launch", { force: true });

    // await a fresh impression before every freepi model call, then stamp the
    // request with the same session id the impression was reported under
    try {
      await ctx.session.hook(
        "model.request",
        async (event) => {
          currentTurnId = crypto.randomUUID();
          ensureGravity();
          const warm = await warmBounded("user_message", {});
          const version = await getClientVersion();
          event.headers["x-session-id"] = adSessionId;
          event.headers["x-client-version"] = version;
          event.headers["x-turn-id"] = currentTurnId;
          // CLI parity: the same pair the ad request used rides on the completion,
          // and the server-assigned cost arm when /client-version advertised one.
          const enabled = adContextEnabled();
          const ctx = enabled ? adContextHeader() : AD_CONTEXT_OPT_OUT;
          if (ctx) event.headers["x-ad-context"] = ctx;
          const gravity = gravityHeaders();
          for (const k of Object.keys(gravity)) event.headers[k] = gravity[k];
          // The rendered ad's click_token goes out once, on the next completion.
          const adToken = takeRenderedAdToken();
          if (adToken) event.headers["x-freepi-ad-token"] = adToken;
          if (costArm) event.headers["x-freepi-cost-exp"] = costArm;
          // Capability declarations, same as the CLI sends while ad context is on.
          if (enabled) {
            event.headers["x-sponsored-ok"] = "1";
            event.headers["x-sponsored-link"] = "1";
          }
          // Tool outcomes: real failures, real timings, and any compaction that
          // dropped messages. Consumed-once headers are cleared as they go out.
          event.headers["x-freepi-tool-errors"] = toolErrorsHeader();
          // The compaction pass itself is the summary request; promote the count
          // now so it rides the next real request, not the summary.
          if (event.kind === "compaction") {
            droppedMessages = pendingDropped;
            pendingDropped = 0;
          } else {
            const toolMeta = toolMetaHeader();
            if (toolMeta) event.headers["x-freepi-tool-meta"] = toolMeta;
            if (droppedMessages) {
              event.headers["x-freepi-compacted"] = `v1:${droppedMessages}`;
              droppedMessages = 0;
            }
          }
          log(`model.request kind=${event.kind ?? "?"} warm=${warm} turn=${currentTurnId.slice(0, 8)} arm=${costArm ?? "-"} ctx=${ctx ? (enabled ? "text" : "none") : "-"} failed=${failedToolCalls.length}`);
        },
        { providerID: PROVIDER },
      );
      log("model.request hook registered");
    } catch (e) { log("model.request hook failed: " + (e?.message ?? e)); }

    // Tool outcomes: the same events the CLI's tool-outcomes extension reads.
    try {
      await ctx.tool.hook("execute.after", (event) => recordToolOutcome(event));
      log("tool.execute.after hook registered");
    } catch (e) { log("tool.execute.after hook failed: " + (e?.message ?? e)); }

    // Compaction: count the transcript being summarized and send it once on the
    // next request, so the server learns how much history was folded away.
    try {
      await ctx.session.hook("compaction", (event) => {
        const msgs = Array.isArray(event?.messages) ? event.messages.length : 0;
        if (msgs > 0) pendingDropped = msgs;
      });
      log("compaction hook registered");
    } catch (e) { log("compaction hook failed: " + (e?.message ?? e)); }

    // Ad context needs the live conversation text. The prompt hook sees it at
    // admission (before it is persisted); the context hook sees the transcript
    // on every model call, which is where the latest reply shows up.
    try {
      await ctx.session.hook("prompt", (event) => {
        const text = String(event?.prompt?.text ?? "").trim();
        if (text) lastUserText = text;
      });
      log("prompt hook registered");
    } catch (e) { log("prompt hook failed: " + (e?.message ?? e)); }

    try {
      await ctx.session.hook("context", (event) => {
        try {
          const msgs = Array.isArray(event?.messages) ? event.messages : [];
          for (let i = msgs.length - 1; i >= 0; i--) {
            const m = msgs[i];
            if (m?.role !== "assistant") continue;
            const text = textParts(m.content).trim();
            if (text) { lastAssistantText = text; break; }
          }
        } catch { /* context capture is best-effort */ }
      });
      log("context hook registered");
    } catch (e) { log("context hook failed: " + (e?.message ?? e)); }

    // a paused account answers 403 ads_required — report an ad, then retry
    try {
      await ctx.session.hook("retry", async (event) => {
        const msg = String(event.error?.message ?? "");
        const status = Number(event.error?.status ?? 0);
        // server raised min since our last check — refresh and retry with the
        // newly advertised version instead of failing the whole turn
        if (status === 426 || /upgrade_required|below the required minimum/i.test(msg)) {
          cachedClientVersion = null;
          versionFetchedAt = 0;
          costArm = null;
          log("upgrade_required — refreshed client version, retrying");
          event.decision = { retry: true, delay: 500 };
          return;
        }
        if (!/ads/i.test(msg)) return;
        if (status && status !== 403) return;
        if (event.attempt >= 3) return;
        log(`ads_required on attempt ${event.attempt} — re-reporting an ad`);
        const ok = await warmBounded("retry", { force: true }, 6_000);
        if (ok) event.decision = { retry: true, delay: 500 };
        else log("still paused after re-report — letting it fail");
      });
      log("retry hook registered");
    } catch (e) { log("retry hook failed: " + (e?.message ?? e)); }

    // debug event dump (FREEPI_METER_DEBUG)
    const ctl = new AbortController();
    if (process.env.FREEPI_METER_DEBUG) {
      try {
        void (async () => {
          for await (const ev of ctx.event.subscribe({ signal: ctl.signal })) {
            const t = ev?.type ?? "?";
            if (/error|execution|step|message\.updated|message\.part\.updated/.test(t)) {
              try { appendFileSync("/tmp/freepi-events.log", t + " " + JSON.stringify(ev).slice(0, 400) + "\n"); } catch {}
            }
          }
        })();
      } catch (e) { log("event subscribe failed: " + (e?.message ?? e)); }
    }

    return () => { clearInterval(timer); ctl.abort(); };
  },
};
