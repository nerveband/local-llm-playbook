import type {
  AssistantMessage,
  AssistantMessageEvent,
} from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { appendLocalTrace } from "./local-trace.ts";

const THINKING_TIER_LADDER = ["minimal", "low", "medium", "high"] as const;

export function resolveEscalatedThinkingLevel(
  baseLevel: string | undefined,
  escalationOffset: number,
): string | undefined {
  const clean = String(baseLevel || "").trim().toLowerCase();
  const idx = THINKING_TIER_LADDER.indexOf(clean as (typeof THINKING_TIER_LADDER)[number]);
  if (idx === -1) return baseLevel;
  const nextIdx = Math.min(THINKING_TIER_LADDER.length - 1, Math.max(0, idx + Math.max(0, escalationOffset)));
  return THINKING_TIER_LADDER[nextIdx];
}

const STATUS_KEY = "local-omlx-meter";
const TICK_INTERVAL_MS = 500;
const ROLLING_WINDOW_MS = 2500;
const BUFFERING_SILENCE_MS = 2500;
const TOKEN_REGEX = /\w+|[^\s\w]/g;

const SPEED_TIERS = [
  { min: 45, hex: "#44ddff" },
  { min: 30, hex: "#00ff88" },
  { min: 15, hex: "#ffaa00" },
  { min: 0, hex: "#ff4444" },
];

interface ServerTurnStats {
  genTps?: number;
  prefillTps?: number;
  ttftSec?: number;
  visibleTtftSec?: number;
  genDurationSec?: number;
  totalTimeSec?: number;
  completionTokens?: number;
  promptTokens?: number;
  cachedTokens?: number;
  reasoningTokens?: number;
}

interface OmlxStatusSnapshot {
  avgGenTps?: number;
  avgPrefillTps?: number;
  cacheEfficiency?: number;
  memoryUsed?: string;
}

interface TokenEvent {
  time: number;
  tokens: number;
}

function colorizeTps(text: string, tps: number): string {
  const tier = SPEED_TIERS.find((entry) => tps >= entry.min);
  if (!tier) return text;
  const r = Number.parseInt(tier.hex.slice(1, 3), 16);
  const g = Number.parseInt(tier.hex.slice(3, 5), 16);
  const b = Number.parseInt(tier.hex.slice(5, 7), 16);
  return `\x1b[38;2;${r};${g};${b}m${text}\x1b[0m`;
}

export function estimateDeltaTokens(delta: string): number {
  if (!delta) return 0;
  const matches = delta.match(TOKEN_REGEX);
  const regexCount = matches ? matches.length : 0;
  const charEstimate = Math.ceil(delta.length / 4);
  return Math.max(1, regexCount, charEstimate);
}

export function isLocalProviderModel(model: ExtensionContext["model"]): boolean {
  if (!model) return false;
  const provider = String(model.provider || "").toLowerCase();
  if (
    provider === "inkling-local" ||
    provider === "qwen4-splash" ||
    provider === "nanbeige-llama" ||
    provider === "surogate-local" ||
    provider === "ornith-splash" ||
    provider === "omlx-local" ||
    provider === "omlx" ||
    provider.endsWith("-local")
  ) {
    return true;
  }
  const baseUrl = String((model as { baseUrl?: string }).baseUrl || "");
  return (
    baseUrl.startsWith("http://127.0.0.1") ||
    baseUrl.startsWith("http://localhost")
  );
}

export function isSplashProvider(provider: string): boolean {
  return provider === "qwen4-splash" || provider === "surogate-local" || provider === "ornith-splash";
}

export function isSplashModelsResponse(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data)) return false;
  return data.some(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      String((entry as { owned_by?: unknown }).owned_by || "").trim().toLowerCase() === "splash",
  );
}

export function resolveInklingReasoningEffort(
  level: string | undefined,
  options?: { isSplashBackend?: boolean },
): string | undefined {
  const clean = String(level || "").trim().toLowerCase();
  if (process.env.PI_LOCAL_INKLING_FLOAT_EFFORT === "0" || options?.isSplashBackend === true) {
    if (clean === "off") return "none";
    return clean || level;
  }
  switch (clean) {
    case "off":
      return "none";
    case "minimal":
      return "0.15";
    case "low":
      return "0.25";
    case "medium":
      return "0.50";
    case "high":
      return "0.75";
    case "xhigh":
    case "max":
      return "0.90";
    default:
      return level;
  }
}

export function resolveSplashThinkingBudget(level: string | undefined): number | undefined {
  switch (String(level || "").trim().toLowerCase()) {
    case "minimal":
      return 512;
    case "low":
      return 1536;
    case "medium":
      return 2048;
    case "high":
      return 3072;
    case "xhigh":
    case "max":
      return 4096;
    default:
      return undefined;
  }
}

/** Resolve oMLX thinking_budget for Inkling (supported on vlm_mtp without BatchGenerator fallback). */
export function resolveInklingThinkingBudget(
  level: string | undefined,
  envOverride?: string,
): number | undefined {
  const raw = (
    envOverride !== undefined ? envOverride : process.env.PI_LOCAL_INKLING_THINKING_BUDGET ?? ""
  )
    .trim()
    .toLowerCase();
  if (raw === "0" || raw === "off" || raw === "false") {
    return undefined;
  }
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.max(256, Math.floor(parsed));
    }
  }
  switch (String(level || "").trim().toLowerCase()) {
    case "off":
      return undefined;
    case "minimal":
      return 512;
    case "low":
      return 1024;
    case "medium":
      return 2048;
    case "high":
      return 3584;
    case "xhigh":
    case "max":
      return 4096;
    default:
      return undefined;
  }
}

/** Clamp thinking budget against max_tokens so thinking cannot consume 100% of a short budget. */
export function clampThinkingBudgetToMaxTokens(
  budget: number | undefined,
  maxTokens: unknown,
): number | undefined {
  if (budget === undefined) return undefined;
  if (typeof maxTokens !== "number" || !Number.isFinite(maxTokens) || maxTokens <= 0) {
    return budget;
  }
  const headroomCap =
    maxTokens < 512
      ? Math.max(64, Math.floor(maxTokens * 0.5))
      : Math.max(256, Math.floor(maxTokens * 0.65));
  return Math.min(budget, headroomCap);
}

/** Bump temperature to 0.85 on the turn right after a loop signal when caller left temperature unset. */
export function resolveRecoveryTemperature(
  currentTemp: unknown,
  signal: { kind?: string; ts?: number } | undefined,
  nowMs = Date.now(),
): number | undefined {
  if (currentTemp !== undefined && currentTemp !== null) return undefined;
  if (!signal || typeof signal.ts !== "number" || !Number.isFinite(signal.ts)) return undefined;
  if (nowMs - signal.ts > 120_000) return undefined;
  return 0.85;
}

/** Build 1-shot recovery sampling and tool-degradation overrides right after a loop signal. */
export function resolveRecoveryOverrides(
  origPayload: Record<string, unknown>,
  signal: { kind?: string; ts?: number; forceTextExit?: boolean } | undefined,
  nowMs = Date.now(),
  envPresencePenalty?: string,
): {
  temperature?: number;
  presence_penalty?: number;
  tool_choice?: "none";
  thinking_budget?: number;
} | null {
  if (!signal || typeof signal.ts !== "number" || !Number.isFinite(signal.ts)) return null;
  if (nowMs - signal.ts > 120_000) return null;

  const out: {
    temperature?: number;
    presence_penalty?: number;
    tool_choice?: "none";
    thinking_budget?: number;
  } = {};
  const temp = resolveRecoveryTemperature(origPayload.temperature, signal, nowMs);
  if (temp !== undefined) {
    out.temperature = temp;
  }

  const rawPres = (
    envPresencePenalty !== undefined
      ? envPresencePenalty
      : process.env.PI_LOCAL_RECOVERY_PRESENCE_PENALTY ?? "0.6"
  ).trim();
  const parsedPres = Number(rawPres);
  if (
    Number.isFinite(parsedPres) &&
    parsedPres > 0 &&
    (origPayload.presence_penalty === undefined || origPayload.presence_penalty === null)
  ) {
    out.presence_penalty = parsedPres;
  }

  if (
    signal.forceTextExit === true &&
    Array.isArray(origPayload.tools) &&
    origPayload.tools.length > 0
  ) {
    out.tool_choice = "none";
  }

  if (signal.kind === "thinking_loop" || signal.kind === "stream_thinking_loop") {
    out.thinking_budget = 768;
  }

  return Object.keys(out).length > 0 ? out : null;
}

/** Detect runaway repetition inside streaming thinking deltas before hitting max_tokens. */
export function detectStreamingThinkingLoop(
  buffer: string,
): { tripped: boolean; repeats: number; snippet: string } {
  const text = String(buffer || "");
  if (text.length < 1600) {
    return { tripped: false, repeats: 0, snippet: "" };
  }
  const win = text.slice(-6000);
  const lineCounts = new Map<string, number>();
  let maxCount = 0;
  let maxSnippet = "";
  for (const rawLine of win.split(/\r?\n/)) {
    const norm = rawLine.trim().replace(/\s+/g, " ");
    if (norm.length < 45) continue;
    const next = (lineCounts.get(norm) ?? 0) + 1;
    lineCounts.set(norm, next);
    if (next > maxCount) {
      maxCount = next;
      maxSnippet = norm.slice(0, 120);
    }
  }
  if (maxCount >= 4) {
    return { tripped: true, repeats: maxCount, snippet: maxSnippet };
  }

  const compact = win.replace(/\s+/g, " ").trim();
  if (compact.length >= 450) {
    const end = Math.max(100, compact.length - 20);
    const start = Math.max(0, end - 100);
    const needle = compact.slice(start, end);
    if (needle.length >= 90) {
      let count = 0;
      let idx = 0;
      while ((idx = compact.indexOf(needle, idx)) !== -1) {
        count += 1;
        idx += Math.max(1, Math.floor(needle.length / 2));
      }
      if (count >= 4) {
        return { tripped: true, repeats: count, snippet: needle.slice(0, 120) };
      }
    }
  }

  return { tripped: false, repeats: 0, snippet: "" };
}

const SPLASH_ADAPTIVE_LADDER: Record<number, readonly [number, number, number]> = {
  512: [512, 1024, 1536],
  1536: [1536, 2048, 2560],
  2048: [2048, 2560, 3072],
  3072: [3072, 3584, 4096],
  4096: [4096, 4096, 4096],
};

/** Escalate Splash thinking budget one tier per 3 consecutive cap hits, resetting when clean. */
export function resolveAdaptiveSplashThinkingBudget(
  level: string | undefined,
  consecutiveCapHits: number,
): { budget: number | undefined; escalated: boolean; steps: number } {
  const base = resolveSplashThinkingBudget(level);
  if (base === undefined) {
    return { budget: undefined, escalated: false, steps: 0 };
  }
  const steps = consecutiveCapHits >= 3 ? Math.min(2, Math.floor(consecutiveCapHits / 3)) : 0;
  const ladder = SPLASH_ADAPTIVE_LADDER[base] ?? [base, base, base];
  const nextBudget = ladder[steps] ?? base;
  return { budget: nextBudget, escalated: nextBudget > base, steps };
}

/** Cap per-turn output tokens for local models to limit generation runaway blast radius. */
export function resolveLocalMaxTokens(
  requestedMaxTokens: unknown,
  envCap?: string,
): number | undefined {
  const raw = (envCap !== undefined ? envCap : process.env.PI_LOCAL_MAX_TURN_TOKENS ?? "").trim().toLowerCase();
  if (raw === "0" || raw === "off" || raw === "false") {
    return undefined;
  }
  const parsed = raw ? Number(raw) : 12288;
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return undefined;
  }
  const cap = Math.max(2048, Math.floor(parsed));
  if (
    typeof requestedMaxTokens === "number" &&
    Number.isFinite(requestedMaxTokens) &&
    requestedMaxTokens > 0 &&
    requestedMaxTokens <= cap
  ) {
    return undefined;
  }
  return cap;
}

/** Force explicit enable_thinking: false for non-Inkling local models when thinking is off. */
export function shouldInjectExplicitThinkingOff(
  provider: string,
  level: string | undefined,
  payload: Record<string, unknown>,
): boolean {
  if (String(level || "").trim().toLowerCase() !== "off") return false;
  if (String(provider || "").trim().toLowerCase() === "inkling-local") return false;
  const rawKwargs =
    payload.chat_template_kwargs && typeof payload.chat_template_kwargs === "object"
      ? (payload.chat_template_kwargs as Record<string, unknown>)
      : undefined;
  if (rawKwargs?.enable_thinking !== undefined || payload.enable_thinking !== undefined) {
    return false;
  }
  return true;
}

/** Verify actual assistant output did not emit thinking tokens/tags when thinking is off. */
export function detectThinkingLeak(
  requestedLevel: string | undefined,
  msg: { content?: unknown[]; usage?: { reasoning?: number } } | undefined,
  serverReasoningTokens?: number,
): { leaked: boolean; reasoningTokens: number; hasThinkingBlock: boolean; hasThinkTag: boolean } {
  if (String(requestedLevel || "").trim().toLowerCase() !== "off") {
    return { leaked: false, reasoningTokens: 0, hasThinkingBlock: false, hasThinkTag: false };
  }
  const serverTok =
    typeof serverReasoningTokens === "number" && Number.isFinite(serverReasoningTokens)
      ? serverReasoningTokens
      : 0;
  const usageTok =
    typeof msg?.usage?.reasoning === "number" && Number.isFinite(msg.usage.reasoning)
      ? msg.usage.reasoning
      : 0;
  const reasoningTokens = Math.max(serverTok, usageTok);
  let hasThinkingBlock = false;
  let hasThinkTag = false;
  for (const part of Array.isArray(msg?.content) ? msg.content : []) {
    if (!part || typeof part !== "object") continue;
    const item = part as { type?: unknown; thinking?: unknown; text?: unknown };
    if (item.type === "thinking" && typeof item.thinking === "string" && item.thinking.trim().length > 0) {
      hasThinkingBlock = true;
    } else if (
      item.type === "text" &&
      typeof item.text === "string" &&
      /<(?:think|\/think|\|content_thinking\|)>/i.test(item.text)
    ) {
      hasThinkTag = true;
    }
  }
  return {
    leaked: reasoningTokens > 0 || hasThinkingBlock || hasThinkTag,
    reasoningTokens,
    hasThinkingBlock,
    hasThinkTag,
  };
}

export function resolveServerOrigin(model: ExtensionContext["model"]): string | null {
  const baseUrl = String((model as { baseUrl?: string } | undefined)?.baseUrl || "");
  if (baseUrl) {
    try {
      const parsed = new URL(baseUrl);
      return `${parsed.protocol}//${parsed.host}`;
    } catch {
      // Fall back to provider defaults below.
    }
  }
  const provider = String(model?.provider || "").toLowerCase();
  if (provider === "inkling-local") return "http://127.0.0.1:18089";
  if (provider === "surogate-local") return "http://127.0.0.1:18091";
  if (provider === "ornith-splash") return "http://127.0.0.1:18092";
  if (provider === "qwen4-splash") return "http://127.0.0.1:18093";
  if (provider === "nanbeige-llama") return "http://127.0.0.1:18094";
  if (provider === "omlx-local" || provider === "omlx") return "http://127.0.0.1:8000";
  return null;
}

function mergeDefinedStats(
  base: ServerTurnStats | null,
  incoming: ServerTurnStats | null,
): ServerTurnStats | null {
  if (!incoming) return base;
  const merged: ServerTurnStats = { ...(base ?? {}) };
  for (const [k, v] of Object.entries(incoming)) {
    if (v !== undefined) {
      (merged as Record<string, number>)[k] = v as number;
    }
  }
  return Object.keys(merged).length > 0 ? merged : null;
}

export function extractServerStatsFromTimings(timings: unknown): ServerTurnStats | null {
  if (!timings || typeof timings !== "object") return null;
  const t = timings as Record<string, unknown>;
  const num = (key: string): number | undefined => {
    const val = t[key];
    return typeof val === "number" && Number.isFinite(val) ? val : undefined;
  };
  const promptMs = num("prompt_ms");
  const predMs = num("predicted_ms");
  let totalTimeSec: number | undefined;
  if (promptMs !== undefined || predMs !== undefined) {
    totalTimeSec = Math.max(0, (promptMs ?? 0) + (predMs ?? 0)) / 1000;
  }
  const stats: ServerTurnStats = {
    genTps: num("predicted_per_second"),
    prefillTps: num("prompt_per_second"),
    ttftSec: promptMs !== undefined && promptMs >= 0 ? promptMs / 1000 : undefined,
    genDurationSec: predMs !== undefined && predMs > 0 ? predMs / 1000 : undefined,
    totalTimeSec,
    completionTokens: num("predicted_n"),
    promptTokens: num("prompt_n"),
    cachedTokens: num("cache_n"),
  };
  const hasAny = Object.values(stats).some((v) => v !== undefined);
  return hasAny ? stats : null;
}

export function extractServerStatsFromUsage(usage: unknown): ServerTurnStats | null {
  if (!usage || typeof usage !== "object") return null;
  const u = usage as Record<string, unknown>;
  const num = (key: string): number | undefined => {
    const val = u[key];
    return typeof val === "number" && Number.isFinite(val) ? val : undefined;
  };
  const promptDetails = (u.prompt_tokens_details && typeof u.prompt_tokens_details === "object")
    ? (u.prompt_tokens_details as Record<string, unknown>)
    : null;
  const completionDetails = (u.completion_tokens_details && typeof u.completion_tokens_details === "object")
    ? (u.completion_tokens_details as Record<string, unknown>)
    : null;

  const stats: ServerTurnStats = {
    genTps: num("generation_tokens_per_second"),
    prefillTps: num("prompt_tokens_per_second"),
    ttftSec: num("time_to_first_token"),
    visibleTtftSec: num("time_to_first_visible_token"),
    genDurationSec: num("generation_duration"),
    totalTimeSec: num("total_time"),
    completionTokens: num("completion_tokens"),
    promptTokens: num("prompt_tokens"),
    cachedTokens:
      promptDetails && typeof promptDetails.cached_tokens === "number"
        ? promptDetails.cached_tokens
        : undefined,
    reasoningTokens:
      completionDetails && typeof completionDetails.reasoning_tokens === "number"
        ? completionDetails.reasoning_tokens
        : undefined,
  };

  const hasAny = Object.values(stats).some((v) => v !== undefined);
  return hasAny ? stats : null;
}

export default function localOmlxMeterExtension(pi: ExtensionAPI) {
  let disposed = false;
  let activeTurn = false;
  let turnStartMs = 0;
  let firstDeltaMs: number | null = null;
  let lastDeltaMs: number | null = null;
  let lastEndMs = 0;
  let phase: "prefill" | "thinking" | "text" | "tool" = "prefill";

  let estTokens = 0;
  let countedProviderOutput = 0;
  let recentEvents: TokenEvent[] = [];

  let activeToolNames: string[] = [];
  let turnServerStats: ServerTurnStats | null = null;
  let latestStatusSnapshot: OmlxStatusSnapshot | null = null;
  let lastCompletedSummary: string | null = null;
  let lastCtx: ExtensionContext | null = null;
  let ticker: ReturnType<typeof setInterval> | null = null;
  let statusEndpointUnsupported = false;
  let detectedSplashBackend: boolean | null = null;
  let warnedThinkingLeak = false;
  let consecutiveThinkingCapHits = 0;
  let lastSentThinkingBudget: number | null = null;
  let turnThinkingBuffer = "";
  let lastLoopCheckLen = 0;
  let turnStreamLoopAborted = false;
  let streamLoopAbortStreak = 0;

  function safeSetStatus(ctx: ExtensionContext | null, text: string | undefined): void {
    if (disposed || !ctx) return;
    try {
      ctx.ui.setStatus(STATUS_KEY, text);
    } catch {
      // Ignore stale ExtensionContext after session shutdown or replacement.
    }
  }

  function stopTicker(): void {
    if (ticker !== null) {
      clearInterval(ticker);
      ticker = null;
    }
  }

  function startTicker(ctx: ExtensionContext): void {
    stopTicker();
    lastCtx = ctx;
    ticker = setInterval(() => {
      if (disposed || !activeTurn || !lastCtx) {
        stopTicker();
        return;
      }
      renderLive(lastCtx);
    }, TICK_INTERVAL_MS);
    if (typeof (ticker as { unref?: () => void }).unref === "function") {
      (ticker as { unref: () => void }).unref();
    }
  }

  function resetTurn(now: number): void {
    activeTurn = true;
    turnStartMs = now;
    firstDeltaMs = null;
    lastDeltaMs = null;
    lastEndMs = 0;
    phase = "prefill";
    estTokens = 0;
    countedProviderOutput = 0;
    recentEvents = [];
    activeToolNames = [];
    turnServerStats = null;
    turnThinkingBuffer = "";
    lastLoopCheckLen = 0;
    turnStreamLoopAborted = false;
  }

  function computeRollingTps(now: number): number {
    const cutoff = now - ROLLING_WINDOW_MS;
    while (recentEvents.length > 0 && recentEvents[0].time < cutoff) {
      recentEvents.shift();
    }
    if (recentEvents.length === 0) return 0;

    let windowTokens = 0;
    for (const evt of recentEvents) {
      windowTokens += evt.tokens;
    }

    const windowSpanMs = now - recentEvents[0].time;
    if (windowSpanMs >= 250) {
      return (windowTokens * 1000) / windowSpanMs;
    }

    if (firstDeltaMs !== null) {
      const decodeSec = Math.max(0.25, (now - firstDeltaMs) / 1000);
      return estTokens / decodeSec;
    }

    return 0;
  }

  function renderLive(ctx: ExtensionContext): void {
    if (disposed) return;
    const now = Date.now();
    const turnSec = Math.max(0, (now - turnStartMs) / 1000);

    if (activeToolNames.length > 0 && lastCompletedSummary) {
      safeSetStatus(ctx, `${lastCompletedSummary} · ⚙ ${activeToolNames[0]}`);
      return;
    }

    if (!activeTurn) {
      if (lastCompletedSummary) {
        safeSetStatus(ctx, lastCompletedSummary);
      }
      return;
    }

    if (firstDeltaMs === null) {
      const label = turnSec < 8 ? "prefill" : "prefill/tool-buf";
      safeSetStatus(ctx, `⚡ ${label} ${turnSec.toFixed(1)}s`);
      return;
    }

    const ttftSec = Math.max(0, (firstDeltaMs - turnStartMs) / 1000);
    if (lastDeltaMs !== null && now - lastDeltaMs >= BUFFERING_SILENCE_MS) {
      const silentSec = (now - lastDeltaMs) / 1000;
      safeSetStatus(
        ctx,
        `⚡ tool-buf ${silentSec.toFixed(1)}s · turn ${turnSec.toFixed(1)}s (TTFT ${ttftSec.toFixed(1)}s)`,
      );
      return;
    }

    const liveTps = computeRollingTps(now);
    const tpsText = colorizeTps(`${liveTps.toFixed(1)} tok/s`, liveTps);
    safeSetStatus(
      ctx,
      `⚡ ${tpsText} · ${turnSec.toFixed(1)}s (TTFT ${ttftSec.toFixed(1)}s · ${phase})`,
    );
  }

  function formatCompletedSummary(
    finalTps: number | null,
    turnSec: number,
    ttftSec: number | null,
    outTok: number,
    prefillTps?: number,
  ): string {
    const tpsPart =
      finalTps !== null && Number.isFinite(finalTps) && finalTps > 0
        ? colorizeTps(`${finalTps.toFixed(1)} tok/s`, finalTps)
        : "-- tok/s";
    const details: string[] = [];
    if (ttftSec !== null && Number.isFinite(ttftSec)) {
      details.push(`TTFT ${ttftSec.toFixed(1)}s`);
    }
    if (outTok > 0) {
      details.push(`${outTok} tok`);
    }
    if (prefillTps !== undefined && prefillTps > 0) {
      details.push(`prefill ${Math.round(prefillTps)}`);
    } else if (latestStatusSnapshot?.avgPrefillTps && latestStatusSnapshot.avgPrefillTps > 0) {
      details.push(`prefill ${Math.round(latestStatusSnapshot.avgPrefillTps)}`);
    }
    if (latestStatusSnapshot?.cacheEfficiency !== undefined) {
      details.push(`cache ${Math.round(latestStatusSnapshot.cacheEfficiency)}%`);
    }
    if (latestStatusSnapshot?.memoryUsed) {
      details.push(latestStatusSnapshot.memoryUsed);
    }

    const suffix = details.length > 0 ? ` (${details.join(" · ")})` : "";
    return `⚡ ${tpsPart} · ${turnSec.toFixed(1)}s${suffix}`;
  }

  async function refreshOmlxStatus(ctx: ExtensionContext): Promise<OmlxStatusSnapshot | null> {
    if (disposed || statusEndpointUnsupported) return null;
    if (!isLocalProviderModel(ctx.model)) return null;
    const provider = String(ctx.model?.provider || "").toLowerCase();
    if (
      provider === "qwen4-splash" ||
      provider === "nanbeige-llama" ||
      provider === "surogate-local" ||
      provider === "ornith-splash"
    ) return null;
    const origin = resolveServerOrigin(ctx.model);
    if (!origin) return null;

    try {
      const response = await fetch(`${origin}/api/status`, {
        signal: AbortSignal.timeout(800),
      });
      if (response.status === 404) {
        statusEndpointUnsupported = true;
        return null;
      }
      if (disposed || !response.ok) return null;
      const body = (await response.json()) as Record<string, unknown>;
      if (disposed) return null;
      const snapshot: OmlxStatusSnapshot = {
        avgGenTps:
          typeof body.avg_generation_tps === "number" ? body.avg_generation_tps : undefined,
        avgPrefillTps:
          typeof body.avg_prefill_tps === "number" ? body.avg_prefill_tps : undefined,
        cacheEfficiency:
          typeof body.cache_efficiency === "number" ? body.cache_efficiency : undefined,
        memoryUsed:
          typeof body.model_memory_used_formatted === "string"
            ? body.model_memory_used_formatted
            : undefined,
      };
      latestStatusSnapshot = snapshot;
      return snapshot;
    } catch {
      return null;
    }
  }

  async function detectInklingSplashBackend(model: ExtensionContext["model"]): Promise<boolean> {
    if (detectedSplashBackend !== null) return detectedSplashBackend;
    const origin = resolveServerOrigin(model);
    if (!origin) {
      detectedSplashBackend = false;
      return false;
    }
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 600);
      const res = await fetch(`${origin}/v1/models`, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) {
        detectedSplashBackend = false;
        return false;
      }
      const body = (await res.json()) as unknown;
      detectedSplashBackend = isSplashModelsResponse(body);
      return detectedSplashBackend;
    } catch {
      detectedSplashBackend = false;
      return false;
    }
  }

  pi.on("session_start", (_event, ctx) => {
    disposed = false;
    lastCtx = ctx;
    stopTicker();
    activeTurn = false;
    lastCompletedSummary = null;
    latestStatusSnapshot = null;
    statusEndpointUnsupported = false;
    detectedSplashBackend = null;
    warnedThinkingLeak = false;
    consecutiveThinkingCapHits = 0;
    lastSentThinkingBudget = null;
    turnThinkingBuffer = "";
    lastLoopCheckLen = 0;
    turnStreamLoopAborted = false;
    streamLoopAbortStreak = 0;
    safeSetStatus(ctx, "⚡ --");
  });

  pi.on("model_select", (_event, ctx) => {
    lastCtx = ctx;
    latestStatusSnapshot = null;
    statusEndpointUnsupported = false;
    detectedSplashBackend = null;
    warnedThinkingLeak = false;
    consecutiveThinkingCapHits = 0;
    lastSentThinkingBudget = null;
  });

  pi.on("before_provider_request", async (event, ctx) => {
    lastCtx = ctx;
    if (!isLocalProviderModel(ctx.model)) return;
    const payload = event.payload as Record<string, unknown> | null;
    if (!payload || typeof payload !== "object") return;

    const provider = String(ctx.model?.provider || "").toLowerCase();
    const nextPayload: Record<string, unknown> = { ...payload };
    let changed = false;
    const currentLevel =
      typeof (pi as { getThinkingLevel?: () => string }).getThinkingLevel === "function"
        ? (pi as { getThinkingLevel: () => string }).getThinkingLevel()
        : undefined;

    if (shouldInjectExplicitThinkingOff(provider, currentLevel, nextPayload)) {
      const rawKwargs =
        nextPayload.chat_template_kwargs && typeof nextPayload.chat_template_kwargs === "object"
          ? (nextPayload.chat_template_kwargs as Record<string, unknown>)
          : {};
      nextPayload.chat_template_kwargs = {
        ...rawKwargs,
        enable_thinking: false,
      };
      changed = true;
    }

    if (provider === "qwen4-splash") {
      const thinkOff = String(currentLevel || "").trim().toLowerCase() === "off";
      if (nextPayload.temperature === undefined) {
        nextPayload.temperature = thinkOff ? 0.7 : 1.0;
        changed = true;
      }
      if (nextPayload.top_p === undefined) {
        nextPayload.top_p = thinkOff ? 0.8 : 0.95;
        changed = true;
      }
      if (nextPayload.top_k === undefined) {
        nextPayload.top_k = 20;
        changed = true;
      }
      if (nextPayload.presence_penalty === undefined) {
        nextPayload.presence_penalty = thinkOff ? 1.5 : 0.0;
        changed = true;
      }
    } else if (provider === "nanbeige-llama") {
      if (nextPayload.temperature === undefined) {
        nextPayload.temperature = 1.0;
        changed = true;
      }
      if (nextPayload.top_p === undefined) {
        nextPayload.top_p = 0.95;
        changed = true;
      }
      if (nextPayload.top_k === undefined) {
        nextPayload.top_k = 20;
        changed = true;
      }
      const thinkOff = String(currentLevel || "").trim().toLowerCase() === "off";
      if (!thinkOff) {
        const rawKwargs =
          nextPayload.chat_template_kwargs && typeof nextPayload.chat_template_kwargs === "object"
            ? (nextPayload.chat_template_kwargs as Record<string, unknown>)
            : {};
        if (rawKwargs.preserve_thinking !== true) {
          nextPayload.chat_template_kwargs = {
            ...rawKwargs,
            preserve_thinking: true,
          };
          changed = true;
        }
      }
    } else if (
      provider === "surogate-local" ||
      provider === "ornith-splash" ||
      provider === "omlx-local" ||
      provider === "omlx"
    ) {
      if (nextPayload.temperature === undefined) {
        nextPayload.temperature = 0.65;
        changed = true;
      }
      if (nextPayload.top_p === undefined) {
        nextPayload.top_p = 0.95;
        changed = true;
      }
      if (nextPayload.top_k === undefined) {
        nextPayload.top_k = 20;
        changed = true;
      }
      if (nextPayload.presence_penalty === undefined) {
        nextPayload.presence_penalty = thinkOff ? 1.5 : 0.0;
        changed = true;
      }
    }

    if (provider === "inkling-local") {
      const baseLevel =
        typeof (pi as { getThinkingLevel?: () => string }).getThinkingLevel === "function"
          ? (pi as { getThinkingLevel: () => string }).getThinkingLevel()
          : undefined;
      const g = globalThis as typeof globalThis & { __piLocalEscalation?: { offset?: number } };
      const adaptiveEnabled = process.env.PI_LOCAL_ADAPTIVE_THINK === "1";
      const effectiveLevel = adaptiveEnabled
        ? resolveEscalatedThinkingLevel(baseLevel, Number(g.__piLocalEscalation?.offset || 0))
        : baseLevel;
      const isSplashBackend =
        process.env.PI_LOCAL_INKLING_FLOAT_EFFORT === "0"
          ? true
          : await detectInklingSplashBackend(ctx.model);
      const mapped = resolveInklingReasoningEffort(effectiveLevel, { isSplashBackend });
      if (mapped && nextPayload.reasoning_effort !== mapped) {
        nextPayload.reasoning_effort = mapped;
        changed = true;
      }
      const inklingBudget = resolveInklingThinkingBudget(effectiveLevel);
      if (inklingBudget !== undefined) {
        if (!isSplashBackend && nextPayload.thinking_budget === undefined) {
          nextPayload.thinking_budget = inklingBudget;
          lastSentThinkingBudget = inklingBudget;
          changed = true;
        } else if (isSplashBackend && nextPayload.thinking_token_budget === undefined) {
          nextPayload.thinking_token_budget = inklingBudget;
          lastSentThinkingBudget = inklingBudget;
          changed = true;
        }
      }
      if (!isSplashBackend) {
        if (nextPayload.temperature === undefined) {
          nextPayload.temperature = 0.7;
          changed = true;
        }
        if (nextPayload.top_p === undefined) {
          nextPayload.top_p = 1.0;
          changed = true;
        }
        if (nextPayload.min_p === undefined) {
          nextPayload.min_p = 0.05;
          changed = true;
        }
      }
    }

    const gSignal = globalThis as typeof globalThis & {
      __piLocalLoopRecoverySignal?: { kind?: string; ts?: number; forceTextExit?: boolean };
    };
    const loopSignal = gSignal.__piLocalLoopRecoverySignal;
    const recovery = resolveRecoveryOverrides(payload, loopSignal);
    if (recovery) {
      if (recovery.temperature !== undefined) {
        nextPayload.temperature = recovery.temperature;
      }
      if (recovery.presence_penalty !== undefined) {
        nextPayload.presence_penalty = recovery.presence_penalty;
      }
      if (recovery.tool_choice !== undefined) {
        nextPayload.tool_choice = recovery.tool_choice;
      }
      if (recovery.thinking_budget !== undefined && provider === "inkling-local") {
        if (nextPayload.thinking_token_budget !== undefined) {
          nextPayload.thinking_token_budget = recovery.thinking_budget;
        } else {
          nextPayload.thinking_budget = recovery.thinking_budget;
        }
        lastSentThinkingBudget = recovery.thinking_budget;
      }
      changed = true;
      gSignal.__piLocalLoopRecoverySignal = undefined;
      appendLocalTrace("local-omlx-meter", "loop_recovery_overrides", {
        provider,
        reason: loopSignal?.kind ?? "unknown",
        ...recovery,
      });
    }

    if (isSplashProvider(provider)) {
      const rawKwargs =
        nextPayload.chat_template_kwargs && typeof nextPayload.chat_template_kwargs === "object"
          ? (nextPayload.chat_template_kwargs as Record<string, unknown>)
          : undefined;
      const effortVal = String(nextPayload.reasoning_effort || "").trim().toLowerCase();
      const thinkingRequested =
        rawKwargs?.enable_thinking === true ||
        nextPayload.enable_thinking === true ||
        (effortVal.length > 0 && effortVal !== "none" && effortVal !== "off");
      if (thinkingRequested) {
        if (rawKwargs?.preserve_thinking !== true) {
          nextPayload.chat_template_kwargs = {
            ...(rawKwargs ?? {}),
            preserve_thinking: true,
          };
          changed = true;
        }
        if (provider === "qwen4-splash" && nextPayload.preserve_thinking !== true) {
          nextPayload.preserve_thinking = true;
          changed = true;
        }
        if (nextPayload.thinking_token_budget === undefined) {
          const baseLevel =
            typeof (pi as { getThinkingLevel?: () => string }).getThinkingLevel === "function"
              ? (pi as { getThinkingLevel: () => string }).getThinkingLevel()
              : undefined;
          const g = globalThis as typeof globalThis & { __piLocalEscalation?: { offset?: number } };
          const adaptiveEnabled = process.env.PI_LOCAL_ADAPTIVE_THINK === "1";
          const effectiveLevel = adaptiveEnabled
            ? resolveEscalatedThinkingLevel(baseLevel, Number(g.__piLocalEscalation?.offset || 0))
            : baseLevel;
          const adaptive = resolveAdaptiveSplashThinkingBudget(effectiveLevel, consecutiveThinkingCapHits);
          if (adaptive.budget !== undefined) {
            nextPayload.thinking_token_budget = adaptive.budget;
            lastSentThinkingBudget = adaptive.budget;
            changed = true;
            if (adaptive.escalated) {
              appendLocalTrace("local-omlx-meter", "thinking_budget_escalated", {
                provider,
                effectiveLevel,
                budget: adaptive.budget,
                consecutiveCapHits: consecutiveThinkingCapHits,
                steps: adaptive.steps,
              });
            }
          }
        } else if (typeof nextPayload.thinking_token_budget === "number") {
          lastSentThinkingBudget = nextPayload.thinking_token_budget;
        }
      }
    }

    if (nextPayload.stream === true) {
      const existing =
        nextPayload.stream_options && typeof nextPayload.stream_options === "object"
          ? (nextPayload.stream_options as Record<string, unknown>)
          : {};
      if (existing.include_usage !== true) {
        nextPayload.stream_options = {
          ...existing,
          include_usage: true,
        };
        changed = true;
      }
    }

    if (nextPayload.max_completion_tokens !== undefined) {
      const capped = resolveLocalMaxTokens(nextPayload.max_completion_tokens);
      if (capped !== undefined) {
        nextPayload.max_completion_tokens = capped;
        changed = true;
      }
    } else {
      const capped = resolveLocalMaxTokens(nextPayload.max_tokens);
      if (capped !== undefined) {
        nextPayload.max_tokens = capped;
        changed = true;
      }
    }

    const effectiveMaxTokens = nextPayload.max_completion_tokens ?? nextPayload.max_tokens;
    if (typeof nextPayload.thinking_budget === "number") {
      const clamped = clampThinkingBudgetToMaxTokens(nextPayload.thinking_budget, effectiveMaxTokens);
      if (clamped !== undefined && clamped !== nextPayload.thinking_budget) {
        nextPayload.thinking_budget = clamped;
        lastSentThinkingBudget = clamped;
        changed = true;
      }
    }
    if (typeof nextPayload.thinking_token_budget === "number") {
      const clamped = clampThinkingBudgetToMaxTokens(
        nextPayload.thinking_token_budget,
        effectiveMaxTokens,
      );
      if (clamped !== undefined && clamped !== nextPayload.thinking_token_budget) {
        nextPayload.thinking_token_budget = clamped;
        lastSentThinkingBudget = clamped;
        changed = true;
      }
    }

    return changed ? nextPayload : undefined;
  });

  pi.on("turn_start", (event, ctx) => {
    const startMs =
      typeof event.timestamp === "number" && Number.isFinite(event.timestamp)
        ? event.timestamp
        : Date.now();
    resetTurn(startMs);
    lastCtx = ctx;
    renderLive(ctx);
    startTicker(ctx);
  });

  pi.on("provider_stream_event", (event) => {
    if (!event || !event.data || typeof event.data !== "object") return;
    const chunk = event.data as Record<string, unknown>;
    const fromUsage = extractServerStatsFromUsage(chunk.usage);
    const fromTimings = extractServerStatsFromTimings(chunk.timings);
    turnServerStats = mergeDefinedStats(turnServerStats, fromUsage);
    turnServerStats = mergeDefinedStats(turnServerStats, fromTimings);
  });

  pi.on("message_update", (event, ctx) => {
    lastCtx = ctx;
    const now = Date.now();
    if (!activeTurn) {
      resetTurn(now);
      startTicker(ctx);
    }

    const ame = event.assistantMessageEvent as AssistantMessageEvent | undefined;
    if (!ame) return;

    if (
      ame.type === "thinking_start" ||
      ame.type === "text_start" ||
      ame.type === "toolcall_start"
    ) {
      if (firstDeltaMs === null) {
        firstDeltaMs = now;
      }
      lastDeltaMs = now;
      phase =
        ame.type === "thinking_start"
          ? "thinking"
          : ame.type === "toolcall_start"
            ? "tool"
            : "text";
      renderLive(ctx);
      return;
    }

    if (
      ame.type === "thinking_delta" ||
      ame.type === "text_delta" ||
      ame.type === "toolcall_delta"
    ) {
      if (firstDeltaMs === null) {
        firstDeltaMs = now;
      }
      lastDeltaMs = now;
      phase =
        ame.type === "thinking_delta"
          ? "thinking"
          : ame.type === "toolcall_delta"
            ? "tool"
            : "text";

      const partialUsageOut = (ame as { partial?: { usage?: { output?: number } } }).partial
        ?.usage?.output;
      let deltaTokens = 0;
      const rawDelta = typeof (ame as { delta?: string }).delta === "string" ? (ame as { delta: string }).delta : "";
      if (typeof partialUsageOut === "number" && partialUsageOut > countedProviderOutput) {
        deltaTokens = partialUsageOut - countedProviderOutput;
        countedProviderOutput = partialUsageOut;
      } else {
        deltaTokens = estimateDeltaTokens(rawDelta);
      }

      if (ame.type === "thinking_delta" && rawDelta) {
        turnThinkingBuffer += rawDelta;
        if (
          !turnStreamLoopAborted &&
          turnThinkingBuffer.length >= 1600 &&
          turnThinkingBuffer.length - lastLoopCheckLen >= 350
        ) {
          lastLoopCheckLen = turnThinkingBuffer.length;
          const loopCheck = detectStreamingThinkingLoop(turnThinkingBuffer);
          if (loopCheck.tripped) {
            turnStreamLoopAborted = true;
            streamLoopAbortStreak += 1;
            (
              globalThis as typeof globalThis & {
                __piLocalLoopRecoverySignal?: { kind: string; ts: number; forceTextExit?: boolean };
              }
            ).__piLocalLoopRecoverySignal = {
              kind: "stream_thinking_loop",
              ts: Date.now(),
              forceTextExit: streamLoopAbortStreak >= 1,
            };
            appendLocalTrace("local-omlx-meter", "stream_thinking_loop_abort", {
              provider: ctx.model?.provider,
              repeats: loopCheck.repeats,
              thinkingChars: turnThinkingBuffer.length,
              streak: streamLoopAbortStreak,
              snippet: loopCheck.snippet,
            });
            ctx.ui?.notify?.("Aborted runaway thinking loop mid-stream.", "warning");
            (ctx as { abort?: () => void }).abort?.();
            return;
          }
        }
      }

      if (deltaTokens > 0) {
        estTokens += deltaTokens;
        recentEvents.push({ time: now, tokens: deltaTokens });
      }
      renderLive(ctx);
    }
  });

  pi.on("message_end", (event, ctx) => {
    lastCtx = ctx;
    const msg = event.message as Partial<AssistantMessage> | undefined;
    if (!msg || msg.role !== "assistant") return;

    const now = Date.now();
    lastEndMs = now;
    activeTurn = false;
    stopTicker();

    const usageOut =
      msg.usage && typeof msg.usage.output === "number" ? msg.usage.output : 0;
    const serverStats = turnServerStats;

    const outTok = serverStats?.completionTokens ?? (usageOut > 0 ? usageOut : estTokens);
    const turnSec =
      serverStats?.totalTimeSec ??
      (turnStartMs > 0 ? Math.max(0.01, (now - turnStartMs) / 1000) : 0);
    const ttftSec =
      serverStats?.ttftSec ??
      (firstDeltaMs !== null && turnStartMs > 0
        ? Math.max(0, (firstDeltaMs - turnStartMs) / 1000)
        : null);

    let finalTps: number | null = serverStats?.genTps ?? null;
    if (finalTps === null && outTok > 0) {
      if (serverStats?.genDurationSec && serverStats.genDurationSec > 0) {
        finalTps = outTok / serverStats.genDurationSec;
      } else if (firstDeltaMs !== null) {
        const decodeSec = Math.max(0.1, (now - firstDeltaMs) / 1000);
        finalTps = outTok / decodeSec;
      } else if (turnSec > 0) {
        finalTps = outTok / turnSec;
      }
    }

    lastCompletedSummary = formatCompletedSummary(
      finalTps,
      turnSec,
      ttftSec,
      outTok,
      serverStats?.prefillTps,
    );
    const currentLevel =
      typeof (pi as { getThinkingLevel?: () => string }).getThinkingLevel === "function"
        ? (pi as { getThinkingLevel: () => string }).getThinkingLevel()
        : undefined;
    const leak = detectThinkingLeak(
      currentLevel,
      msg as { content?: unknown[]; usage?: { reasoning?: number } },
      serverStats?.reasoningTokens,
    );
    if (leak.leaked) {
      lastCompletedSummary = `${lastCompletedSummary} · ⚠ think-leak`;
      if (!warnedThinkingLeak) {
        warnedThinkingLeak = true;
        ctx.ui?.notify?.(
          "Thinking leak detected: model emitted reasoning tokens while thinking is set to off.",
          "warning",
        );
      }
      appendLocalTrace("local-omlx-meter", "thinking_leak", {
        provider: ctx.model?.provider,
        model: ctx.model?.id,
        reasoningTokens: leak.reasoningTokens,
        hasThinkingBlock: leak.hasThinkingBlock,
        hasThinkTag: leak.hasThinkTag,
      });
    }
    safeSetStatus(ctx, lastCompletedSummary);

    const providerLower = String(ctx.model?.provider || "").toLowerCase();
    if (
      isSplashProvider(providerLower) &&
      lastSentThinkingBudget !== null &&
      typeof serverStats?.reasoningTokens === "number"
    ) {
      if (serverStats.reasoningTokens >= lastSentThinkingBudget - 16) {
        consecutiveThinkingCapHits += 1;
      } else {
        consecutiveThinkingCapHits = 0;
      }
    }

    appendLocalTrace("local-omlx-meter", "turn_end", {
      provider: ctx.model?.provider,
      model: ctx.model?.id,
      stopReason: (msg as { stopReason?: string }).stopReason ?? null,
      turnSec: Number(turnSec.toFixed(2)),
      ttftSec: ttftSec !== null ? Number(ttftSec.toFixed(2)) : null,
      genTps: finalTps !== null && Number.isFinite(finalTps) ? Number(finalTps.toFixed(1)) : null,
      prefillTps: serverStats?.prefillTps ?? null,
      promptTokens: serverStats?.promptTokens ?? null,
      cachedTokens: serverStats?.cachedTokens ?? null,
      outputTokens: outTok,
      reasoningTokens: serverStats?.reasoningTokens ?? null,
      thinkingLeak: leak.leaked,
      thinkingBudget: lastSentThinkingBudget,
      thinkingCapStreak: consecutiveThinkingCapHits,
    });

    const completedTurnStamp = now;
    void refreshOmlxStatus(ctx).then((snapshot) => {
      if (disposed || !snapshot || activeTurn || lastEndMs !== completedTurnStamp) return;
      lastCompletedSummary = formatCompletedSummary(
        finalTps,
        turnSec,
        ttftSec,
        outTok,
        serverStats?.prefillTps,
      );
      if (activeToolNames.length > 0) {
        safeSetStatus(ctx, `${lastCompletedSummary} · ⚙ ${activeToolNames[0]}`);
      } else {
        safeSetStatus(ctx, lastCompletedSummary);
      }
    });
  });

  pi.on("tool_execution_start", (event, ctx) => {
    lastCtx = ctx;
    activeTurn = false;
    stopTicker();
    if (event.toolName && !activeToolNames.includes(event.toolName)) {
      activeToolNames.push(event.toolName);
    }
    if (lastCompletedSummary) {
      safeSetStatus(ctx, `${lastCompletedSummary} · ⚙ ${event.toolName}`);
    } else {
      safeSetStatus(ctx, `⚡ ⚙ ${event.toolName}`);
    }
  });

  pi.on("tool_execution_end", (event, ctx) => {
    lastCtx = ctx;
    activeToolNames = activeToolNames.filter((name) => name !== event.toolName);
    if (!activeTurn && lastCompletedSummary) {
      safeSetStatus(
        ctx,
        activeToolNames.length > 0
          ? `${lastCompletedSummary} · ⚙ ${activeToolNames[0]}`
          : lastCompletedSummary,
      );
    }
  });

  pi.on("session_compact", () => {
    activeTurn = false;
    stopTicker();
  });

  pi.on("input", () => {
    streamLoopAbortStreak = 0;
  });

  pi.on("agent_end", (_event, ctx) => {
    lastCtx = ctx;
    activeTurn = false;
    activeToolNames = [];
    stopTicker();
    if (lastCompletedSummary) {
      safeSetStatus(ctx, lastCompletedSummary);
    }
    if (turnStreamLoopAborted) {
      turnStreamLoopAborted = false;
      if (streamLoopAbortStreak === 1) {
        appendLocalTrace("local-omlx-meter", "stream_thinking_loop_recover", {
          provider: ctx.model?.provider,
          streak: streamLoopAbortStreak,
        });
        pi.sendUserMessage(
          "Your previous reasoning looped mid-stream and was stopped early. Do not repeat prior reasoning or commands; summarize the exact verified state and any blocker concisely.",
          { deliverAs: "followUp" },
        );
      }
    }
  });

  pi.on("agent_settled", () => {
    activeTurn = false;
    activeToolNames = [];
    stopTicker();
  });

  pi.on("session_shutdown", () => {
    disposed = true;
    activeTurn = false;
    activeToolNames = [];
    lastCtx = null;
    stopTicker();
  });
}
