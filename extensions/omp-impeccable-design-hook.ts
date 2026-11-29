import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const DESIGN_EXTS = new Set([
  ".tsx",
  ".jsx",
  ".html",
  ".htm",
  ".vue",
  ".svelte",
  ".astro",
  ".css",
  ".scss",
  ".sass",
  ".less",
]);

const SCRIPT_EXTS = new Set([".js", ".mjs", ".cjs", ".ts"]);
const UI_NAME_RE = /(?:^|[-_.])(ui|view|component|page|style|modal|panel|layout|theme)(?:[-_.]|$)/i;
const PROJECT_MARKERS = ["PRODUCT.md", "DESIGN.md", ".impeccable", "package.json", "index.html", "review.html"];
const CLEAN_ACK_MARKER = "No deterministic design-quality issues found";

/**
 * Locate the installed impeccable launcher script across standard skillshare and harness paths.
 */
export function resolveImpeccableLauncher(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string | null {
  const candidates: string[] = [];
  if (env.IMPECCABLE_HOOK_SCRIPT && env.IMPECCABLE_HOOK_SCRIPT.trim()) {
    candidates.push(env.IMPECCABLE_HOOK_SCRIPT.trim());
  }
  candidates.push(
    path.join(homeDir, ".agents", "skills", "impeccable", "scripts", "impeccable"),
    path.join(homeDir, ".claude", "skills", "impeccable", "scripts", "impeccable"),
    path.join(homeDir, ".config", "skillshare", "skills-shared", "impeccable", "scripts", "impeccable"),
    path.join(homeDir, ".config", "skillshare", "skills", "impeccable", "scripts", "impeccable"),
  );
  for (const candidate of candidates) {
    try {
      const st = fs.statSync(candidate);
      if (st.isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

/**
 * Return true when an edited file path should trigger Impeccable's UI detector hook.
 */
export function isDesignRelevantPath(filePath: string, cwd: string): boolean {
  if (!filePath || !filePath.trim()) return false;
  const trimmed = filePath.trim();
  const ext = path.extname(trimmed).toLowerCase();
  if (DESIGN_EXTS.has(ext)) return true;
  if (!SCRIPT_EXTS.has(ext)) return false;

  const base = path.basename(trimmed, ext);
  if (UI_NAME_RE.test(base)) return true;

  const dir = path.dirname(path.isAbsolute(trimmed) ? trimmed : path.resolve(cwd, trimmed));
  for (const checkDir of [dir, cwd]) {
    for (const marker of PROJECT_MARKERS) {
      if (fs.existsSync(path.join(checkDir, marker))) {
        return true;
      }
    }
    try {
      const entries = fs.readdirSync(checkDir);
      if (entries.some((name) => /\.(?:html?|css)$/i.test(name))) {
        return true;
      }
    } catch {
      // Ignore unreadable directory.
    }
  }
  return false;
}

/**
 * Execute `impeccable hook` with a Claude/Codex JSON payload and return any finding reminder.
 */
export function runImpeccableHook(
  launcher: string,
  payload: Record<string, unknown>,
  cwd: string,
  timeoutMs: number = 5000,
): string {
  try {
    const stdout = execFileSync(launcher, ["hook"], {
      input: `${JSON.stringify(payload)}\n`,
      cwd,
      encoding: "utf-8",
      timeout: timeoutMs,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const raw = String(stdout || "").trim();
    if (!raw) return "";
    const parsed = JSON.parse(raw) as {
      hookSpecificOutput?: { additionalContext?: unknown };
      additionalContext?: unknown;
    };
    const ctxText = parsed?.hookSpecificOutput?.additionalContext ?? parsed?.additionalContext ?? "";
    const text = typeof ctxText === "string" ? ctxText.trim() : "";
    if (!text) return "";
    if (text.includes(CLEAN_ACK_MARKER)) return "";
    return text;
  } catch {
    return "";
  }
}

function getSessionKey(ctx: { sessionManager?: { getSessionId?: () => string } }): string {
  try {
    const id = ctx?.sessionManager?.getSessionId?.();
    if (id && typeof id === "string") return id;
  } catch {
    // Fall back to PID-scoped session key.
  }
  return `omp-${process.pid}`;
}

/**
 * OMP extension wiring Impeccable PostToolUse immediate checks and Stop deep-pass findings.
 */
export default function ompImpeccableDesignHook(pi: ExtensionAPI): void {
  const touchedUiFiles = new Set<string>();
  let deepPassSent = false;
  let lastStopReason = "";

  const reset = () => {
    touchedUiFiles.clear();
    deepPassSent = false;
    lastStopReason = "";
  };

  pi.on("session_start", reset);

  pi.on("message_end", (event) => {
    const msg = (event as { message?: { role?: string; stopReason?: string } })?.message;
    if (msg?.role === "assistant") {
      lastStopReason = String(msg.stopReason || "");
    }
  });

  pi.on("tool_result", (event, ctx) => {
    if (process.env.IMPECCABLE_HOOK_DISABLED === "1") return undefined;
    if ((event as { isError?: boolean }).isError) return undefined;
    const toolName = String(event.toolName || "");
    if (toolName !== "write" && toolName !== "edit" && toolName !== "apply_patch") return undefined;

    const launcher = resolveImpeccableLauncher();
    if (!launcher) return undefined;

    const ev = event as { input?: Record<string, unknown>; args?: Record<string, unknown>; content?: unknown[] };
    const input = ev.input ?? ev.args;
    const rawPath = String(input?.path ?? input?.file_path ?? input?.file ?? "").trim();
    if (!rawPath || !isDesignRelevantPath(rawPath, ctx.cwd)) return undefined;

    const absPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(ctx.cwd, rawPath);
    touchedUiFiles.add(absPath);
    deepPassSent = false;

    const finding = runImpeccableHook(
      launcher,
      {
        session_id: getSessionKey(ctx),
        hook_event_name: "PostToolUse",
        tool_name: toolName === "edit" ? "Edit" : toolName === "apply_patch" ? "apply_patch" : "Write",
        tool_input: { file_path: absPath },
      },
      ctx.cwd,
      5000,
    );
    if (!finding) return undefined;

    const existing = Array.isArray(ev.content) ? ev.content : [];
    return {
      content: [...existing, { type: "text" as const, text: `\n${finding}` }],
    };
  });

  pi.on("agent_end", (_event, ctx) => {
    if (process.env.IMPECCABLE_HOOK_DISABLED === "1") return;
    if (touchedUiFiles.size === 0 || deepPassSent) return;
    if (lastStopReason === "aborted") return;

    const launcher = resolveImpeccableLauncher();
    if (!launcher) return;

    deepPassSent = true;
    const deepFinding = runImpeccableHook(
      launcher,
      {
        session_id: getSessionKey(ctx),
        hook_event_name: "Stop",
        stop_hook_active: false,
      },
      ctx.cwd,
      15000,
    );
    if (!deepFinding) return;

    if (ctx.hasUI) {
      ctx.ui.notify("Impeccable deep pass found design issues.", "warning");
    }
    const api = pi as unknown as {
      sendMessage?: (msg: Record<string, unknown>, opts?: Record<string, unknown>) => void;
      sendUserMessage?: (msg: string, opts?: Record<string, unknown>) => void;
    };
    if (typeof api.sendMessage === "function") {
      api.sendMessage(
        {
          customType: "impeccable-deep-pass",
          content: deepFinding,
          display: true,
        },
        { triggerTurn: true },
      );
    } else if (typeof api.sendUserMessage === "function") {
      api.sendUserMessage(deepFinding, { deliverAs: "followUp" });
    }
  });
}
