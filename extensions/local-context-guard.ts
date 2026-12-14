import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendLocalTrace } from "./local-trace.ts";

interface AdaptiveEscalationState {
  offset: number;
  errorStreak: number;
  cleanStreak: number;
  criticPending?: boolean;
}

function updateEscalationSignal(kind: "error" | "clean"): void {
  const g = globalThis as typeof globalThis & { __piLocalEscalation?: AdaptiveEscalationState };
  const st = g.__piLocalEscalation ?? (g.__piLocalEscalation = { offset: 0, errorStreak: 0, cleanStreak: 0 });
  if (kind === "error") {
    st.errorStreak += 1;
    st.cleanStreak = 0;
    if (st.errorStreak >= 2 && st.offset < 2) {
      st.offset += 1;
      st.errorStreak = 0;
    }
  } else {
    st.cleanStreak += 1;
    st.errorStreak = 0;
    if (st.cleanStreak >= 2 && st.offset > 0) {
      st.offset -= 1;
      st.cleanStreak = 0;
    }
  }
}

const DEFAULT_MAX_TOOL_CHARS = Number(process.env.PI_LOCAL_MAX_TOOL_CHARS || 6000);
const DEFAULT_MAX_TOOL_LINES = Number(process.env.PI_LOCAL_MAX_TOOL_LINES || 120);
const DEFAULT_MAX_SED_CHARS = Number(process.env.PI_LOCAL_MAX_SED_CHARS || 12000);
const DEFAULT_MAX_SED_LINES = Number(process.env.PI_LOCAL_MAX_SED_LINES || 220);
const DEFAULT_MAX_READ_CHARS = Number(process.env.PI_LOCAL_MAX_READ_CHARS || 20000);
const DEFAULT_MAX_READ_LINES = Number(process.env.PI_LOCAL_MAX_READ_LINES || 400);
const DEFAULT_MAX_EXEMPT_DOC_CHARS = Number(process.env.PI_LOCAL_MAX_EXEMPT_DOC_CHARS || 36000);

const GUARDED_SHELL_TOOLS = new Set(["bash", "powershell", "grep", "find", "ls"]);
const EXEMPT_DOC_PATH_RE =
  /(?:^|\/)(?:SKILL|PROMPT|AGENTS|CLAUDE|notes)\.md\b|\.pi-handoff(?:\.last)?\.md\b|\/(?:skills|skills-shared|skillshare|prompts)\/[^\s'"]*|\/reference\/[^\s'"]+\.md\b/i;
const SHELL_READ_CMD_RE = /\b(?:cat|head|tail|sed|bat|less)\b/;
const EXPLICIT_SED_SLICE_RE = /^\s*sed\s+-n\s+['"]?\d+,\d+p['"]?\s+\S+/;

function isExemptInstructionTarget(
  toolName: string,
  input: Record<string, unknown> | undefined,
): boolean {
  if (!input) return false;
  if (toolName === "read") {
    const filePath = String(input.path ?? input.file_path ?? "");
    return EXEMPT_DOC_PATH_RE.test(filePath);
  }
  if (toolName === "bash") {
    const cmd = typeof input.command === "string" ? input.command : "";
    return SHELL_READ_CMD_RE.test(cmd) && EXEMPT_DOC_PATH_RE.test(cmd);
  }
  return false;
}

function isExplicitLineSliceCommand(
  toolName: string,
  input: Record<string, unknown> | undefined,
): boolean {
  if (toolName !== "bash" || !input) return false;
  const cmd = typeof input.command === "string" ? input.command : "";
  return EXPLICIT_SED_SLICE_RE.test(cmd);
}

function slugifyCwd(cwd: string): string {
  const cleaned = cwd.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned.slice(-60) || "workspace";
}

function spillLogToDisk(
  cwd: string,
  toolName: string,
  toolCallId: string,
  fullText: string,
): string | null {
  try {
    const dir = path.join(os.tmpdir(), "pi-local-tool-logs", slugifyCwd(cwd));
    fs.mkdirSync(dir, { recursive: true });
    const safeId = (toolCallId || "call").replace(/[^a-zA-Z0-9_-]+/g, "").slice(-16) || "call";
    const filename = `${Date.now()}-${toolName}-${safeId}.log`;
    const fullPath = path.join(dir, filename);
    fs.writeFileSync(fullPath, fullText, "utf-8");
    return fullPath;
  } catch {
    return null;
  }
}

function trimWithHeadAndTail(
  fullText: string,
  headLines: number,
  tailLines: number,
  maxChars: number,
): { snippet: string; totalLines: number; omittedLines: number } {
  const lines = fullText.split(/\r?\n/);
  const totalLines = lines.length;

  let headText = "";
  let tailText = "";
  let omittedLines = 0;

  if (totalLines > headLines + tailLines + 5) {
    const head = lines.slice(0, headLines);
    const tail = lines.slice(-tailLines);
    omittedLines = totalLines - head.length - tail.length;
    headText = head.join("\n");
    tailText = tail.join("\n");
  } else {
    const half = Math.max(400, Math.floor((maxChars - 200) / 2));
    headText = fullText.slice(0, half);
    tailText = fullText.slice(-half);
  }

  const budgetHead = Math.floor((maxChars - 300) * 0.45);
  const budgetTail = Math.floor((maxChars - 300) * 0.55);
  if (headText.length > budgetHead) {
    headText = `${headText.slice(0, Math.max(200, budgetHead))}\n... [head truncated]`;
  }
  if (tailText.length > budgetTail) {
    tailText = `[tail truncated] ...\n${tailText.slice(-Math.max(200, budgetTail))}`;
  }

  const marker =
    omittedLines > 0
      ? `\n\n... [${omittedLines} middle lines omitted for local speed] ...\n\n`
      : `\n\n... [middle output omitted for local speed] ...\n\n`;

  return {
    snippet: `${headText}${marker}${tailText}`,
    totalLines,
    omittedLines,
  };
}

export function summarizeCallSignature(toolName: string, input: Record<string, unknown> | undefined): string {
  if (!input) return toolName;
  try {
    const normalized: Record<string, unknown> = {};
    for (const key of Object.keys(input).sort()) {
      const val = input[key];
      if (toolName === "bash" && key === "command" && typeof val === "string") {
        normalized[key] = val.trim().replace(/\s+/g, " ");
      } else {
        normalized[key] = val;
      }
    }
    const hash = crypto.createHash("sha256").update(JSON.stringify(normalized)).digest("hex").slice(0, 16);
    return `${toolName}:${hash}`;
  } catch {
    return toolName;
  }
}

const HARD_HEREDOC_CHARS = Number(process.env.PI_LOCAL_HARD_HEREDOC_CHARS || 1000);
const PYTHON_PATCH_HEREDOC_MAX_CHARS = Number(process.env.PI_LOCAL_PYTHON_HEREDOC_CHARS || 4000);
const NOTES_APPEND_MAX_CHARS = Number(process.env.PI_LOCAL_NOTES_HEREDOC_CHARS || 2500);
const HARD_PYTHON_INLINE_CHARS = Number(process.env.PI_LOCAL_HARD_PYTHON_INLINE_CHARS || 800);
const HARD_PYTHON_PROBE_STREAK = Number(process.env.PI_LOCAL_HARD_PYTHON_STREAK || 5);
const INLINE_PROBE_STREAK_WARN = Number(process.env.PI_LOCAL_INLINE_PROBE_WARN || 3);
const LOOP_CIRCUIT_BREAKER_LIMIT = Number(process.env.PI_LOCAL_LOOP_BREAKER_LIMIT || 4);
const WORKSPACE_SCRATCH_RE = /^_(?:explore|probe|debug|verify|test|check)[a-z0-9_-]*\.(?:py|js|mjs|cjs)$/i;

export function isWorkspaceScratchScript(toolName: string, input: Record<string, unknown> | undefined): string | null {
  if (toolName !== "write" || !input) return null;
  const p = String(input.path ?? input.file_path ?? "").trim();
  if (!p) return null;
  const base = path.basename(p);
  return WORKSPACE_SCRATCH_RE.test(base) ? base : null;
}

export function isTmpScratchScriptWrite(toolName: string, input: Record<string, unknown> | undefined): boolean {
  if (!input) return false;
  if (toolName === "write") {
    const p = String(input.path ?? input.file_path ?? "");
    return /^\/(?:private\/)?(?:var\/)?tmp\/.*\.(?:py|js|mjs|cjs)$/i.test(p);
  }
  if (toolName === "bash") {
    const cmd = typeof input.command === "string" ? input.command : "";
    const header = cmd.split(/\r?\n/, 1)[0] ?? "";
    return /(?:>>?|tee(?:\s+-a)?)\s*["']?\/(?:private\/)?(?:var\/)?tmp\/[^\s"'|;&]+\.(?:py|js|mjs|cjs)\b/i.test(header);
  }
  return false;
}

/** Detect slow whole-filesystem find scans starting from root `/`. */
export function isRootFilesystemFind(toolName: string, input: Record<string, unknown> | undefined): boolean {
  if (toolName !== "bash" || !input) return false;
  const cmd = typeof input.command === "string" ? input.command : "";
  if (!cmd) return false;
  if (/\s-maxdepth\s+[12]\b/.test(cmd)) return false;
  return /(?:^|[;&|(\s])find\s+\/(?:\s|$)/.test(cmd);
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Convert mistaken `pi-verify-ui` direct tool calls into executable `bash` invocations. */
export function repairMisnamedCliToolCall(item: { name?: string; arguments?: unknown }): boolean {
  if (!item || (item.name !== "pi-verify-ui" && item.name !== "pi_verify_ui")) return false;
  if (!item.arguments || typeof item.arguments !== "object" || Array.isArray(item.arguments)) return false;
  const args = item.arguments as Record<string, unknown>;
  const target = String(args.path ?? args.file ?? args.url ?? args.target ?? "").trim();
  if (!target) return false;
  const parts = ["pi-verify-ui", shellSingleQuote(target)];
  if (args.dom === true || args.fast === true) parts.push("--dom");
  const evalJs = String(args.evalJs ?? args.eval_js ?? "").trim();
  if (evalJs) parts.push("--eval-js", shellSingleQuote(evalJs));
  item.name = "bash";
  item.arguments = { command: parts.join(" ") };
  return true;
}

function isHeredocCommand(toolName: string, input: Record<string, unknown> | undefined): { isHeredoc: boolean; length: number } {
  if (toolName !== "bash" || !input) return { isHeredoc: false, length: 0 };
  const cmd = typeof input.command === "string" ? input.command : "";
  return {
    isHeredoc: /<<['"]?[A-Za-z0-9_]+['"]?/.test(cmd),
    length: cmd.length,
  };
}

function isNotesAppendHeredoc(toolName: string, input: Record<string, unknown> | undefined): boolean {
  if (toolName !== "bash" || !input) return false;
  const cmd = typeof input.command === "string" ? input.command : "";
  return /^\s*cat\s+>>\s*(?:\.\/)?notes\.md\s+<<['"]?[A-Za-z0-9_]+['"]?/.test(cmd);
}

/** Detect surgical inline Python heredoc patches (python3 - <<'EOF') vs full-file shell dumps. */
export function isPythonPatchHeredoc(cmd: string): boolean {
  return /^\s*(?:\S*\/)?python3?\s+-\s*<<['"]?[A-Za-z0-9_]+['"]?/.test(String(cmd || ""));
}

function isLargeHeredocCommand(toolName: string, input: Record<string, unknown> | undefined): boolean {
  const info = isHeredocCommand(toolName, input);
  if (!info.isHeredoc) return false;
  if (isNotesAppendHeredoc(toolName, input)) return false;
  const cmd = typeof input?.command === "string" ? input.command : "";
  if (isPythonPatchHeredoc(cmd) && info.length < PYTHON_PATCH_HEREDOC_MAX_CHARS) return false;
  return info.length >= 400;
}

/** Block large shell heredoc file dumps while allowing bounded notes.md and surgical Python patches. */
export function isHardBlockedHeredocCommand(toolName: string, input: Record<string, unknown> | undefined): boolean {
  const info = isHeredocCommand(toolName, input);
  if (!info.isHeredoc) return false;
  const cmd = typeof input?.command === "string" ? input.command : "";
  if (isNotesAppendHeredoc(toolName, input)) {
    return info.length >= NOTES_APPEND_MAX_CHARS;
  }
  if (isPythonPatchHeredoc(cmd)) {
    return info.length >= PYTHON_PATCH_HEREDOC_MAX_CHARS;
  }
  return info.length >= HARD_HEREDOC_CHARS;
}

function isPythonInlineProbe(toolName: string, input: Record<string, unknown> | undefined): boolean {
  if (toolName !== "bash" || !input) return false;
  const cmd = typeof input.command === "string" ? input.command.trim() : "";
  return Boolean(cmd && /\bpython3?\s+-c\b/.test(cmd));
}

function isShellReadProbe(toolName: string, input: Record<string, unknown> | undefined): boolean {
  if (toolName !== "bash" || !input) return false;
  const cmd = typeof input.command === "string" ? input.command.trim() : "";
  if (!cmd) return false;
  if (isExplicitLineSliceCommand(toolName, input)) return false;
  if (/(?:^|\s)(?:\.\/)?notes\.md(?:\s|$)/.test(cmd)) return false;
  return /^\s*(?:cat|head|tail|sed|nl)\b/.test(cmd) || /\bgrep\b[^\n|]*\|\s*(?:sed|head|tail)\b/.test(cmd);
}

const NOOP_SHELL_RE =
  /^\s*(?:echo|printf|true|:)(?:\s+["']?[A-Za-z0-9_ .:-]{0,30}["']?)?\s*$/;

/** Detect trivial no-op shell commands (echo/printf/true/:) used without pipes, redirects, or chaining. */
export function isNoopShellCommand(
  toolName: string,
  input: Record<string, unknown> | undefined,
): boolean {
  if (toolName !== "bash" || !input) return false;
  const cmd = typeof input.command === "string" ? input.command.trim() : "";
  if (!cmd || /[|><;&`$]/.test(cmd)) return false;
  return NOOP_SHELL_RE.test(cmd);
}

/** Extract target source/UI file path from in-place sed -i or perl -i/-pi shell edits. */
export function extractBashInPlaceEditTarget(cmd: string): string | null {
  if (!cmd) return null;
  const segments = cmd.split(/\s*(?:&&|\|\||;|\|)\s*/);
  for (const seg of segments) {
    const trimmed = seg.trim();
    if (!trimmed) continue;
    const isSedInPlace =
      /^(?:\S*\/)?sed\b/.test(trimmed) && /(?:^|\s)-(?:[A-Za-z]*i\S*)(?=\s|$)/.test(trimmed);
    const isPerlInPlace =
      /^(?:\S*\/)?perl\b/.test(trimmed) && /(?:^|\s)-(?:[A-Za-z]*i\S*)(?=\s|$)/.test(trimmed);
    if (!isSedInPlace && !isPerlInPlace) continue;
    const match = trimmed.match(/['"]?([^\s'"]+\.(?:js|mjs|cjs|ts|css|html?|py))['"]?\s*$/i);
    if (match?.[1]) {
      return match[1];
    }
  }
  return null;
}

/** Return true when repeated loop blocks should abort a runaway agent turn. */
export function evaluateLoopCircuitBreaker(streak: number, limit = LOOP_CIRCUIT_BREAKER_LIMIT): boolean {
  return limit > 0 && streak >= limit;
}

/** Return true when either consecutive or windowed loop blocks hit the breaker threshold. */
export function evaluateWindowedLoopBreaker(
  recentBlockFlags: readonly boolean[],
  consecutive: number,
  limit = LOOP_CIRCUIT_BREAKER_LIMIT,
  windowSize = 10,
): boolean {
  if (limit <= 0) return false;
  if (consecutive >= limit) return true;
  const recentHits = recentBlockFlags.slice(-windowSize).filter(Boolean).length;
  return recentHits >= limit;
}

/** Detect repeated reasoning paragraphs or chunks inside a thinking block. */
export function detectThinkingRepetitionLoop(
  thinkingText: string,
): { repeated: boolean; repeats: number; snippet: string } {
  const text = String(thinkingText || "");
  if (text.length < 400) {
    return { repeated: false, repeats: 0, snippet: "" };
  }
  const lineCounts = new Map<string, number>();
  let maxCount = 0;
  let maxSnippet = "";
  for (const rawLine of text.split(/\r?\n/)) {
    const norm = rawLine.trim().replace(/\s+/g, " ");
    if (norm.length < 40) continue;
    const next = (lineCounts.get(norm) ?? 0) + 1;
    lineCounts.set(norm, next);
    if (next > maxCount) {
      maxCount = next;
      maxSnippet = norm.slice(0, 120);
    }
  }
  if (maxCount >= 4) {
    return { repeated: true, repeats: maxCount, snippet: maxSnippet };
  }

  const tail = text.slice(-8000).replace(/\s+/g, " ").trim();
  if (tail.length >= 400) {
    const chunkCounts = new Map<string, number>();
    for (let i = 0; i + 100 <= tail.length; i += 50) {
      const chunk = tail.slice(i, i + 100);
      const next = (chunkCounts.get(chunk) ?? 0) + 1;
      chunkCounts.set(chunk, next);
      if (next > maxCount) {
        maxCount = next;
        maxSnippet = chunk.slice(0, 120);
      }
    }
    if (maxCount >= 4) {
      return { repeated: true, repeats: maxCount, snippet: maxSnippet };
    }
  }

  return { repeated: false, repeats: 0, snippet: "" };
}

/** Return true when two consecutive thinking blocks are byte-identical or share >= 85% prefix. */
export function isClonedThinkingBlock(prevThinking: string, currThinking: string): boolean {
  const a = String(prevThinking || "").trim().replace(/\s+/g, " ");
  const b = String(currThinking || "").trim().replace(/\s+/g, " ");
  if (a.length < 200 || b.length < 200) return false;
  if (a === b) return true;
  const minLen = Math.min(a.length, b.length);
  const maxLen = Math.max(a.length, b.length);
  if (minLen / maxLen < 0.85) return false;
  let common = 0;
  while (common < minLen && a.charCodeAt(common) === b.charCodeAt(common)) {
    common += 1;
  }
  return common >= Math.floor(minLen * 0.85);
}

/** Cancel threshold-triggered compaction if a thinking loop already triggered a prior compaction without progress. */
export function shouldCancelThresholdCompactionDuringLoop(
  reason: string | undefined,
  recentThinkingLoopCount: number,
  compactionsSinceProgress: number,
): boolean {
  return (
    String(reason || "").trim().toLowerCase() === "threshold" &&
    recentThinkingLoopCount >= 1 &&
    compactionsSinceProgress >= 1
  );
}

/** Format up to 5 recent failed or blocked actions into a compact graveyard reminder. */
export function formatBlockedActionsNote(actions: readonly string[]): string {
  const unique: string[] = [];
  for (const raw of actions) {
    const clean = String(raw || "").trim().replace(/\s+/g, " ").slice(0, 80);
    if (clean && !unique.includes(clean)) {
      unique.push(clean);
      if (unique.length >= 5) break;
    }
  }
  if (unique.length === 0) return "";
  return `Already failed or blocked (do not retry): ${unique.join("; ")}.`;
}

const MODIFIED_CODE_SKIP_RE = /^(?:node_modules|\.git|__pycache__|output|DataExport)/i;
const CODE_OR_UI_EXT_RE = /\.(?:py|js|mjs|cjs|ts|css|html?)$/i;

/** Find recently modified code or UI files (up to 1 subdirectory deep) after bash mutations. */
export function findRecentlyModifiedCodeFiles(cwd: string, sinceMs: number): string[] {
  const results: string[] = [];
  if (!cwd) return results;
  const cutoff = sinceMs - 50;

  const scanDir = (dir: string, prefix: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (MODIFIED_CODE_SKIP_RE.test(entry.name) || entry.name.startsWith(".")) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = path.join(dir, entry.name);
      if (entry.isFile()) {
        if (!CODE_OR_UI_EXT_RE.test(entry.name)) continue;
        try {
          if (fs.statSync(abs).mtimeMs >= cutoff) {
            results.push(rel);
          }
        } catch {
          // Ignore transient stat failures.
        }
      } else if (entry.isDirectory() && depth < 1) {
        scanDir(abs, rel, depth + 1);
      }
    }
  };

  scanDir(cwd, "", 0);
  results.sort();
  return results.slice(0, 12);
}

/** Detect repeating 2-to-4 step periodic tool-call cycles (e.g. A->B->C->A->B->C). */
export function detectPeriodicToolCycle(
  history: readonly string[],
): { period: number; repeats: number } | null {
  for (const period of [2, 3, 4]) {
    if (history.length < period * 2) continue;
    let repeats = 1;
    for (let offset = period; offset + period <= history.length; offset += period) {
      let match = true;
      for (let k = 0; k < period; k += 1) {
        if (history[history.length - period + k] !== history[history.length - offset - period + k]) {
          match = false;
          break;
        }
      }
      if (!match) break;
      repeats += 1;
    }
    if (repeats >= 2) {
      return { period, repeats };
    }
  }
  return null;
}

const MAX_REPAIR_FILE_BYTES = 2_097_152;
const SLOW_BASH_MS = Number(process.env.PI_LOCAL_SLOW_BASH_MS || 60000);
const MAX_PREMATURE_RETRIES = 2;
const AGENT_BROWSER_EVAL_BATCH_NUDGE = Number(process.env.PI_LOCAL_AB_EVAL_NUDGE || 3);
const SHORT_BASH_STREAK_NUDGE = Number(process.env.PI_LOCAL_SHORT_BASH_NUDGE || 4);
const HASHLINE_EDIT_EXAMPLE =
  '{"path": "file.py", "edits": [{"op": "replace", "pos": "12#ZP", "lines": ["..."]}]}';
const BETTER_EDIT_EXAMPLE =
  '{"file": "file.py", "edits": [{"anchor_from": "a1B2", "anchor_to": "c3D4", "text": "..."}]}';
const STANDARD_EDIT_EXAMPLE =
  '{"path": "file.py", "edits": [{"oldText": "...", "newText": "..."}]}';

/** Return the edit tool JSON example matching the active pi-local edit mode. */
export function getEditToolExample(
  modeOrHashline: boolean | string | undefined = process.env.PI_LOCAL_EDIT_MODE ||
    (process.env.PI_LOCAL_HASHLINE === "1" ? "hashline" : "standard"),
): string {
  if (modeOrHashline === true || modeOrHashline === "hashline") return HASHLINE_EDIT_EXAMPLE;
  if (modeOrHashline === "better-edit") return BETTER_EDIT_EXAMPLE;
  return STANDARD_EDIT_EXAMPLE;
}
const VERIFY_SCRIPT_CMD_RE =
  /(?:^|[\s/])(?:_?verify|verify_|_?harness|test_)[a-zA-Z0-9_.-]*\.(?:js|mjs|cjs|py)\b/i;

export interface AssistantTurnSnapshot {
  stopReason?: string;
  toolCallCount: number;
  visibleText: string;
  thinkingChars: number;
  thinkingText?: string;
  hadToolCallsInSession: boolean;
}

/** Detect when a local model stops mid-task (thinking loop, length-truncated call, blank output after thinking, or announced intent). */
export function detectPrematureStop(
  snapshot: AssistantTurnSnapshot,
): "thinking_loop_truncated" | "length_truncated" | "empty_after_thinking" | "announced_intent" | null {
  if (!snapshot.hadToolCallsInSession || snapshot.toolCallCount > 0) return null;
  const stop = String(snapshot.stopReason || "").toLowerCase();
  if (stop === "length") {
    if (
      snapshot.visibleText.trim().length === 0 &&
      (snapshot.thinkingChars >= 8000 ||
        (snapshot.thinkingText && detectThinkingRepetitionLoop(snapshot.thinkingText).repeated))
    ) {
      return "thinking_loop_truncated";
    }
    return "length_truncated";
  }
  if (stop !== "stop") return null;
  const trimmed = snapshot.visibleText.trim();
  if (trimmed.length === 0) {
    return "empty_after_thinking";
  }
  if (
    trimmed.length <= 400 &&
    (trimmed.endsWith(":") ||
      /\b(?:let me|now i(?:'ll| will)|i(?:'ll| will) now|next,?\s+i(?:'ll| will)|i am going to)\b[^.?!]{0,140}(?::|\.\.\.)?\s*$/i.test(
        trimmed,
      ))
  ) {
    return "announced_intent";
  }
  return null;
}

/** Extract named agent-browser sessions opened or closed by a bash command. */
export function extractAgentBrowserSessions(cmd: string): { opened: string[]; closed: string[] } {
  const opened: string[] = [];
  const closed: string[] = [];
  if (!cmd || !/\bagent-browser\b/.test(cmd)) return { opened, closed };
  const sessionMatch = cmd.match(/\bAGENT_BROWSER_SESSION=(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.:-]+))/);
  const sess = sessionMatch ? (sessionMatch[1] ?? sessionMatch[2] ?? sessionMatch[3] ?? "").trim() : "";
  if (!sess) return { opened, closed };
  if (/\bagent-browser\b[^\n;&|]*\bclose\b/.test(cmd)) {
    closed.push(sess);
  } else if (/\bagent-browser\b[^\n;&|]*\bopen\b/.test(cmd)) {
    opened.push(sess);
  }
  return { opened, closed };
}

const HARD_FILE_CHURN_TEST = Number(process.env.PI_LOCAL_HARD_CHURN_TEST || 14);
const HARD_FILE_CHURN_ANY = Number(process.env.PI_LOCAL_HARD_CHURN_ANY || 20);
const HARD_CLI_LOOP_LIMIT = Number(process.env.PI_LOCAL_HARD_CLI_LOOP || 14);
const VERIFY_HELPER_FILE_RE =
  /(?:^|\/)(?:(?:test|verify|check|probe|geo_check|prev_check)[_-][a-z0-9_.-]*|[a-z0-9_.-]*(?:_check|_test|_verify|_probe|_harness)|probe|report)\.(?:js|mjs|cjs|py|ts)$/i;

/** Identify test/verification helper scripts where repeated micro-edits signal a loop. */
export function isVerifyHelperFile(rawPath: string): boolean {
  const norm = String(rawPath || "").trim().replace(/^\.\//, "");
  return Boolean(norm && VERIFY_HELPER_FILE_RE.test(norm));
}

/** Track repeated write/edit churn against a single file (filename-agnostic). */
export function evaluateFileModifyChurn(
  counts: Map<string, number>,
  rawPath: string,
): { path: string; count: number; shouldNudge: boolean } | null {
  const norm = String(rawPath || "").trim().replace(/^\.\//, "");
  if (!norm) return null;
  const count = (counts.get(norm) ?? 0) + 1;
  counts.set(norm, count);
  const shouldNudge = count >= 8 && (count - 8) % 4 === 0;
  return { path: norm, count, shouldNudge };
}

/** Hard-block excessive micro-iteration on a single file (stricter for test/probe helpers). */
export function checkFileChurnBlock(
  counts: Map<string, number>,
  rawPath: string,
): { path: string; count: number; limit: number; isVerifyHelper: boolean } | null {
  const norm = String(rawPath || "").trim().replace(/^\.\//, "");
  if (!norm) return null;
  const count = counts.get(norm) ?? 0;
  const isHelper = isVerifyHelperFile(norm);
  const limit = isHelper ? HARD_FILE_CHURN_TEST : HARD_FILE_CHURN_ANY;
  if (limit > 0 && count >= limit) {
    return { path: norm, count, limit, isVerifyHelper: isHelper };
  }
  return null;
}

/** Hard-block repeated turn-by-turn invocations of the same CLI family (e.g. pi-verify-ui). */
export function checkCliLoopBlock(
  counts: Map<string, number>,
  cmd: string,
): { family: string; count: number; limit: number } | null {
  const family = extractCliCommandFamily(cmd);
  if (!family || HARD_CLI_LOOP_LIMIT <= 0) return null;
  const count = counts.get(family) ?? 0;
  if (count >= HARD_CLI_LOOP_LIMIT) {
    return { family, count, limit: HARD_CLI_LOOP_LIMIT };
  }
  return null;
}

/** Warn when pi-verify-ui checks an HTML bundle older than the last edited JS/CSS/HTML source. */
export interface PiVerifyUiVisualWarnings {
  warnings: string[];
  screenshotPath: string | null;
  missingScreenshot: boolean;
}

/**
 * Extract deterministic visual/layout warnings and screenshot inspection prompts from pi-verify-ui JSON output.
 */
export function extractPiVerifyUiVisualWarnings(outputText: string): PiVerifyUiVisualWarnings {
  const empty: PiVerifyUiVisualWarnings = { warnings: [], screenshotPath: null, missingScreenshot: false };
  if (!outputText || !outputText.trim()) return empty;

  const lines = outputText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("{") && l.endsWith("}"));
  if (lines.length === 0) return empty;

  let parsed: Record<string, unknown> | null = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const cand = JSON.parse(lines[i]) as Record<string, unknown>;
      if (cand && typeof cand === "object" && "mode" in cand && "ok" in cand) {
        parsed = cand;
        break;
      }
    } catch {
      // Ignore non-JSON lines.
    }
  }
  if (!parsed) return empty;

  const warnings: string[] = [];
  const occludedCount = Number(parsed.occludedControlCount || 0);
  if (occludedCount > 0) {
    const items = Array.isArray(parsed.occludedControls) ? parsed.occludedControls : [];
    const detail = items
      .slice(0, 3)
      .map((entry) => {
        if (!entry || typeof entry !== "object") return "control";
        const rec = entry as { selector?: unknown; coveredBy?: unknown };
        return `${String(rec.selector || "control")} covered by ${String(rec.coveredBy || "element")}`;
      })
      .join("; ");
    warnings.push(
      `[ACTION REQUIRED: pi-verify-ui detected ${occludedCount} occluded interactive control(s): ${detail}. Fix fixed/sticky z-index or layout padding so controls are clickable.]`,
    );
  }

  const overflowPx = Number(parsed.horizontalOverflowPx || 0);
  if (overflowPx > 4) {
    const vp = typeof parsed.viewport === "string" && parsed.viewport ? ` at viewport ${parsed.viewport}` : "";
    warnings.push(
      `[Visual layout warning: Horizontal page overflow of ${overflowPx}px detected${vp}. Fix container width or responsive wrapping so nothing clips horizontally.]`,
    );
  }

  const screenshotPath =
    typeof parsed.screenshot === "string" && parsed.screenshot.trim() ? parsed.screenshot.trim() : null;
  const missingScreenshot = parsed.mode === "chrome-cdp" && !screenshotPath;

  return { warnings, screenshotPath, missingScreenshot };
}

/** Strip heredoc payload lines so text written into notes/files never masquerades as shell commands. */
export function stripHeredocBodies(cmd: string): string {
  if (!cmd || !cmd.includes("<<")) return cmd;
  const lines = cmd.split(/\r?\n/);
  const kept: string[] = [];
  let activeDelim: string | null = null;
  for (const line of lines) {
    if (activeDelim !== null) {
      if (line.trim() === activeDelim) {
        activeDelim = null;
      }
      continue;
    }
    kept.push(line);
    const m = line.match(/<<-?\s*(?:'([A-Za-z_][A-Za-z0-9_]*)'|"([A-Za-z_][A-Za-z0-9_]*)"|([A-Za-z_][A-Za-z0-9_]*))/);
    if (m) {
      activeDelim = m[1] ?? m[2] ?? m[3] ?? null;
    }
  }
  return kept.join("\n");
}

/** Detect common pi-verify-ui usage pitfalls (piping through head/tail or console.log instead of return). */
export function detectPiVerifyUiUsageTips(cmd: string, outputText: string): string[] {
  const shellCmd = stripHeredocBodies(cmd);
  if (!shellCmd || !/\bpi-verify-ui\b/.test(shellCmd)) return [];
  const tips: string[] = [];
  if (/\bpi-verify-ui\b(?:(?!&&)[^\n;])*\|\s*(?:head|tail)\b/.test(shellCmd)) {
    tips.push(
      "[pi-verify-ui tip: Do not pipe pi-verify-ui through head/tail; it already emits 1 compact JSON line and piping hides crash/OOM diagnostics.]",
    );
  }
  if (
    /--eval-js\b/.test(shellCmd) &&
    /\bconsole\.log\b/.test(shellCmd) &&
    /"custom"\s*:\s*null\b/.test(outputText || "")
  ) {
    tips.push(
      '[pi-verify-ui tip: --eval-js captures the returned value in JSON "custom" (not console.log). Return an object/array (e.g. "return { ok: true, ... };").]',
    );
  }
  if (
    /"mode"\s*:\s*"happy-dom"/.test(outputText || "") &&
    /"pageErrors"\s*:\s*\[[^\]]*is not defined/i.test(outputText || "")
  ) {
    tips.push(
      "[pi-verify-ui tip: happy-dom isolates top-level const/let per <script> tag (unlike Chrome). Assign shared data on window (e.g. window.REPORT = ...) or combine inline data and app code into one <script> tag.]",
    );
  }
  return tips;
}

export function detectStaleHtmlBundle(
  cmd: string,
  cwd: string,
  lastSourceEdit: { file: string; mtimeMs: number } | null,
): { htmlFile: string; sourceFile: string } | null {
  const shellCmd = stripHeredocBodies(cmd);
  if (!shellCmd || !/\bpi-verify-ui\b/.test(shellCmd) || !lastSourceEdit) return null;
  const invokeMatch = shellCmd.match(/\bpi-verify-ui\b[^\n;|&]*/);
  const invokeSeg = invokeMatch?.[0] ?? "";
  const match = invokeSeg.match(/(?:^|\s)(?:"([^"\s]+\.html?)"|'([^'\s]+\.html?)'|([^\s"';&|]+\.html?))/i);
  const rawHtml = (match?.[1] ?? match?.[2] ?? match?.[3] ?? "").trim();
  if (!rawHtml) return null;
  const expanded = rawHtml.replace(/^\$\{?PWD\}?\//, `${cwd}/`);
  const absHtml = path.isAbsolute(expanded) ? expanded : path.resolve(cwd, expanded);
  const htmlBase = path.basename(absHtml);
  const srcBase = path.basename(lastSourceEdit.file);
  if (htmlBase === srcBase) return null;
  try {
    const st = fs.statSync(absHtml);
    if (st.mtimeMs + 100 < lastSourceEdit.mtimeMs) {
      return { htmlFile: htmlBase, sourceFile: srcBase };
    }
  } catch {
    return null;
  }
  return null;
}

/** Classify repeated turn-by-turn external CLI families that should be batched. */
export function extractCliCommandFamily(cmd: string): string | null {
  const shellCmd = stripHeredocBodies(cmd);
  if (!shellCmd) return null;
  if (/\bpi-verify-ui\b/.test(shellCmd)) return "pi-verify-ui";
  if (/\bagent-browser\b/.test(shellCmd)) return "agent-browser";
  if (/\bbrowser-use\b/.test(shellCmd)) return "browser-use";
  if (/^\s*(?:[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)*(?:curl|wget|http)\b/.test(shellCmd)) {
    return "http-cli";
  }
  return null;
}

/** Normalize an error signature across non-consecutive turns for strategy-pivot detection. */
export function normalizeErrorClass(toolName: string, errorText: string): string | null {
  const lines = String(errorText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return null;
  const salient =
    lines.find((l) =>
      /\b(?:Error|Exception|AssertionError|ENOENT|EACCES|SyntaxError|TypeError|ReferenceError|ValueError|KeyError|FileNotFoundError|failed)\b|\[E_[A-Z_]+\]/i.test(
        l,
      ),
    ) ?? lines[0];
  const norm = salient
    .replace(/\b\d+#[A-Za-z0-9]{2,4}\b/g, "<ref>")
    .replace(/:\d+(?::\d+)?\b/g, ":<n>")
    .replace(/"[^"\r\n]{1,80}"/g, "<str>")
    .replace(/'[^'\r\n]{1,80}'/g, "<str>")
    .replace(/\b\d+\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .slice(0, 100);
  return norm ? `${toolName}:${norm}` : null;
}

function resolveWorkspacePath(filePath: string, cwd: string): string | null {
  const trimmed = filePath.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("~/")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return path.isAbsolute(trimmed) ? trimmed : path.resolve(cwd, trimmed);
}

function closeUnbalancedJsonContainers(src: string): string {
  const stack: string[] = [];
  let inStr = false;
  let esc = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inStr) {
      if (esc) {
        esc = false;
      } else if (ch === "\\") {
        esc = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === "[") {
      stack.push("]");
    } else if (ch === "{") {
      stack.push("}");
    } else if ((ch === "]" || ch === "}") && stack.length > 0 && stack[stack.length - 1] === ch) {
      stack.pop();
    }
  }
  if (inStr || stack.length === 0) return src;
  return src.replace(/,\s*$/, "") + stack.reverse().join("");
}

function normalizeRelaxedJsonString(src: string): string {
  let out = "";
  let mode: "code" | "double" | "single" = "code";
  let esc = false;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (mode === "double") {
      if (esc) {
        esc = false;
        if (ch === "'") {
          out += "'";
        } else {
          out += "\\" + ch;
        }
        continue;
      }
      if (ch === "\\") {
        esc = true;
        continue;
      }
      if (ch === '"') {
        mode = "code";
      }
      out += ch;
      continue;
    }

    if (mode === "single") {
      if (esc) {
        esc = false;
        if (ch === "'") {
          out += "'";
        } else if (ch === '"') {
          out += '\\"';
        } else {
          out += "\\" + ch;
        }
        continue;
      }
      if (ch === "\\") {
        esc = true;
        continue;
      }
      if (ch === "'") {
        mode = "code";
        out += '"';
      } else if (ch === '"') {
        out += '\\"';
      } else if (ch === "\n") {
        out += "\\n";
      } else if (ch === "\r") {
        out += "\\r";
      } else {
        out += ch;
      }
      continue;
    }

    if (ch === '"') {
      mode = "double";
      out += ch;
    } else if (ch === "'") {
      mode = "single";
      out += '"';
    } else {
      out += ch;
    }
  }
  return closeUnbalancedJsonContainers(out.replace(/,\s*([}\]])/g, "$1"));
}

function normalizeDoubleEscapedJsonQuotes(src: string): string {
  // Repair over-escaped `\\"` / `\\\\"` inside JSON strings where the quote is not closing a JSON token.
  return src
    .replace(/\\\\+"/g, '\\"')
    .replace(/\\"(?=[^\s,}\]:])/g, '\\"');
}

function nextNonWsIndex(src: string, start: number): number {
  let k = start;
  while (k < src.length && /\s/.test(src[k])) k += 1;
  return k;
}

/** Repair JSON strings containing unescaped inner quotes, invalid escapes, or stray closing brackets/parens. */
function repairMalformedJsonString(src: string): string {
  const stack: string[] = [];
  let inStr = false;
  let esc = false;
  let out = "";

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inStr) {
      if (esc) {
        esc = false;
        if (ch === "'") {
          out += "'";
        } else if ('"\\/bfnrtu'.includes(ch)) {
          out += "\\" + ch;
        } else {
          out += "\\\\" + ch;
        }
        continue;
      }
      if (ch === "\\") {
        esc = true;
        continue;
      }
      if (ch === "\n") {
        out += "\\n";
        continue;
      }
      if (ch === "\r") {
        out += "\\r";
        continue;
      }
      if (ch === "\t") {
        out += "\\t";
        continue;
      }
      if (ch === '"') {
        const top = stack[stack.length - 1] ?? "";
        const j = nextNonWsIndex(src, i + 1);
        const nextChar = j < src.length ? src[j] : "";
        let isClosing = j >= src.length || (nextChar === ":" && top === "}");
        if (!isClosing && nextChar === "}" && top === "}") {
          const after = src.slice(nextNonWsIndex(src, j + 1));
          isClosing = after.length === 0 || /^[,}\]]/.test(after);
        } else if (!isClosing && nextChar === "]" && top === "]") {
          const afterIdx = nextNonWsIndex(src, j + 1);
          const parentTop = stack.length >= 2 ? stack[stack.length - 2] : "";
          if (afterIdx >= src.length) {
            isClosing = true;
          } else {
            const after = src.slice(afterIdx);
            if (parentTop === "}") {
              isClosing = /^[,}\]]/.test(after) || after.startsWith('"');
            } else {
              isClosing = /^[,}\]]/.test(after);
            }
          }
        } else if (!isClosing && nextChar === ",") {
          const rest = src.slice(j + 1);
          if (top === "}") {
            isClosing = /^\s*"[A-Za-z0-9_$-]+"\s*:/.test(rest);
          } else if (top === "]") {
            isClosing = /^\s*(?:\{|\[|"(?:[^"\\]|\\.)*"\s*(?:,|\]|\})|-?\d+(?:\.\d+)?\s*(?:,|\]|\})|true|false|null|\])/.test(
              rest,
            );
          }
        }
        if (isClosing) {
          inStr = false;
          out += '"';
        } else {
          out += '\\"';
        }
        continue;
      }
      out += ch;
      continue;
    }

    if (ch === '"') {
      inStr = true;
      out += '"';
    } else if (ch === "[") {
      stack.push("]");
      out += "[";
    } else if (ch === "{") {
      stack.push("}");
      out += "{";
    } else if (ch === "]") {
      if (stack[stack.length - 1] === "]") {
        stack.pop();
        out += "]";
      }
      // Drop stray ']' when top expects '}' (e.g. ..."]], "end": ...).
    } else if (ch === "}") {
      if (stack[stack.length - 1] === "}" && stack.length > 0) {
        stack.pop();
        out += "}";
      } else if (stack[stack.length - 1] === "]") {
        stack.pop();
        out += "]";
        if (stack[stack.length - 1] === "}") {
          stack.pop();
          out += "}";
        }
      }
    } else if (ch === ")" && stack.length > 0 && /^\s*\)*\s*$/.test(src.slice(i))) {
      // Drop stray trailing ')' at EOF before closing open containers.
      continue;
    } else {
      out += ch;
    }
  }

  if (inStr) {
    out += '"';
  }
  out = out.replace(/,\s*([}\]])/g, "$1").replace(/,\s*$/, "");
  if (stack.length > 0) {
    out += stack.reverse().join("");
  }
  return out;
}

function tryParseJsonObjectOrArray(raw: string): unknown {
  let cleaned = raw.trim();
  if (!cleaned) return null;
  const fence = cleaned.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```\s*$/i);
  if (fence) {
    cleaned = fence[1].trim();
  }

  const baseCandidates = [cleaned, cleaned.replace(/,\s*([}\]])/g, "$1")];
  if (cleaned.includes('"""')) {
    const fixedTriple = cleaned
      .replace(/:\s*"""([\s\S]*?)"""(?=\s*[,}\]])/g, (_m, inner: string) => `: ${JSON.stringify(inner)}`)
      .replace(/,\s*([}\]])/g, "$1");
    baseCandidates.push(fixedTriple);
  }

  const attempts: string[] = [];
  const repairAttempts: string[] = [];
  for (const base of baseCandidates) {
    attempts.push(base);
    attempts.push(closeUnbalancedJsonContainers(base));
    const relaxed = normalizeRelaxedJsonString(base);
    if (relaxed !== base) attempts.push(relaxed);
    if (/\\+"/.test(base)) {
      const unescaped = normalizeDoubleEscapedJsonQuotes(base);
      attempts.push(unescaped);
      attempts.push(closeUnbalancedJsonContainers(unescaped));
      attempts.push(normalizeRelaxedJsonString(unescaped));
      repairAttempts.push(repairMalformedJsonString(unescaped));
    }
    repairAttempts.push(repairMalformedJsonString(base));
  }
  attempts.push(...repairAttempts);

  const seen = new Set<string>();
  for (const candidate of attempts) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      return JSON.parse(candidate);
    } catch {
      // Try next fallback
    }
  }
  return null;
}

function parseXmlEditString(raw: string): { oldText: string; newText: string } | null {
  const oldMatch = raw.match(/<oldText>([\s\S]*?)<\/oldText>|<old_text>([\s\S]*?)<\/old_text>/i);
  const newMatch = raw.match(/<newText>([\s\S]*?)<\/newText>|<new_text>([\s\S]*?)<\/new_text>/i);
  if (!oldMatch || !newMatch) return null;
  return {
    oldText: oldMatch[1] ?? oldMatch[2] ?? "",
    newText: newMatch[1] ?? newMatch[2] ?? "",
  };
}

function normalizeEditItem(item: unknown): { value: Record<string, unknown> | null; changed: boolean } {
  let obj: unknown = item;
  let changed = false;
  if (typeof item === "string") {
    const parsed = tryParseJsonObjectOrArray(item);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { value: null, changed: false };
    }
    obj = parsed;
    changed = true;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { value: null, changed: false };
  }
  const rec = obj as Record<string, unknown>;
  if (typeof rec.oldText !== "string") {
    const aliasOld = typeof rec.old_text === "string" ? rec.old_text : typeof rec.old_string === "string" ? rec.old_string : null;
    if (aliasOld !== null) {
      rec.oldText = aliasOld;
      changed = true;
    }
  }
  if (typeof rec.newText !== "string") {
    const aliasNew = typeof rec.new_text === "string" ? rec.new_text : typeof rec.new_string === "string" ? rec.new_string : null;
    if (aliasNew !== null) {
      rec.newText = aliasNew;
      changed = true;
    }
  }
  return { value: rec, changed };
}

function countLiteralOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  while (true) {
    const found = haystack.indexOf(needle, idx);
    if (found === -1) break;
    count += 1;
    idx = found + needle.length;
  }
  return count;
}

function splitLinesWithEol(text: string): { text: string; eol: string; start: number }[] {
  const out: { text: string; eol: string; start: number }[] = [];
  const re = /([^\r\n]*)(\r\n|\n|\r|$)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match[0] === "" && re.lastIndex >= text.length) break;
    out.push({ text: match[1], eol: match[2], start: match.index });
    if (match[0] === "") break;
  }
  return out;
}

function leadingSpaces(line: string): string {
  const m = line.match(/^([ \t]*)/);
  return m ? m[1] : "";
}

function shiftBlockIndent(text: string, oldNonEmpty: string[], diskNonEmpty: string[]): string {
  if (oldNonEmpty.length === 0 || oldNonEmpty.length !== diskNonEmpty.length) return text;
  const oldIndent0 = leadingSpaces(oldNonEmpty[0]);
  const diskIndent0 = leadingSpaces(diskNonEmpty[0]);
  const oldSpacesOnly = /^[ ]*$/.test(oldIndent0) && /^[ ]*$/.test(diskIndent0);
  if (!oldSpacesOnly) return text;
  const delta = diskIndent0.length - oldIndent0.length;
  if (delta === 0) return text;
  for (let i = 1; i < oldNonEmpty.length; i++) {
    const d = leadingSpaces(diskNonEmpty[i]).length - leadingSpaces(oldNonEmpty[i]).length;
    if (!/^[ ]*$/.test(leadingSpaces(oldNonEmpty[i])) || !/^[ ]*$/.test(leadingSpaces(diskNonEmpty[i])) || d !== delta) {
      return text;
    }
  }
  return text
    .split(/(\r\n|\n)/)
    .map((part) => {
      if (part === "\n" || part === "\r\n" || part.trim() === "") return part;
      if (delta > 0) return " ".repeat(delta) + part;
      const rm = Math.min(-delta, leadingSpaces(part).length);
      return part.slice(rm);
    })
    .join("");
}

/** Repair stringified or XML edit arguments and recover unique whitespace/line-ending mismatches safely. */
export function repairEditArguments(args: Record<string, unknown>, cwd: string): boolean {
  let changed = false;

  if (args.edits === undefined && typeof args.edit === "string") {
    const xmlPair = parseXmlEditString(args.edit);
    if (xmlPair) {
      args.edits = [xmlPair];
      delete args.edit;
      changed = true;
    } else {
      const parsed = tryParseJsonObjectOrArray(args.edit);
      if (Array.isArray(parsed)) {
        args.edits = parsed;
        delete args.edit;
        changed = true;
      } else if (parsed && typeof parsed === "object") {
        args.edits = [parsed];
        delete args.edit;
        changed = true;
      }
    }
  }

  if (typeof args.edits === "string") {
    const parsed = tryParseJsonObjectOrArray(args.edits);
    if (Array.isArray(parsed)) {
      args.edits = parsed;
      changed = true;
    } else if (parsed && typeof parsed === "object") {
      args.edits = [parsed];
      changed = true;
    }
  }

  if (Array.isArray(args.edits)) {
    const nextEdits: unknown[] = [];
    for (const item of args.edits) {
      const norm = normalizeEditItem(item);
      if (norm.value) {
        nextEdits.push(norm.value);
        if (norm.changed) changed = true;
      } else {
        nextEdits.push(item);
      }
    }
    args.edits = nextEdits;
  } else {
    const normTop = normalizeEditItem(args);
    if (normTop.changed) changed = true;
  }

  const filePath = String(args.path ?? args.file_path ?? args.file ?? "");
  const isBetterEditPayload =
    process.env.PI_LOCAL_EDIT_MODE === "better-edit" ||
    typeof args.file === "string" ||
    (Array.isArray(args.edits) &&
      args.edits.some(
        (entry) =>
          entry &&
          typeof entry === "object" &&
          typeof (entry as Record<string, unknown>).anchor_from === "string",
      ));
  if (isBetterEditPayload) return changed;
  const absPath = resolveWorkspacePath(filePath, cwd);
  if (!absPath) return changed;

  let diskText = "";
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > MAX_REPAIR_FILE_BYTES) return changed;
    diskText = fs.readFileSync(absPath, "utf-8");
  } catch {
    return changed;
  }

  const editTargets: Record<string, unknown>[] = [];
  if (Array.isArray(args.edits)) {
    for (const entry of args.edits) {
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const rec = entry as Record<string, unknown>;
        if (typeof rec.oldText === "string" && typeof rec.newText === "string") {
          editTargets.push(rec);
        }
      }
    }
  } else if (typeof args.oldText === "string" && typeof args.newText === "string") {
    editTargets.push(args);
  }

  const diskSegs = splitLinesWithEol(diskText);
  const diskUsesCrlf = diskText.includes("\r\n");

  for (const edit of editTargets) {
    const oldText = edit.oldText as string;
    const newText = edit.newText as string;
    if (!oldText || diskText.includes(oldText)) continue;

    // Cascade 1: unique CRLF <-> LF line-ending match.
    const normDisk = diskText.replace(/\r\n/g, "\n");
    const normOld = oldText.replace(/\r\n/g, "\n");
    if (normOld && countLiteralOccurrences(normDisk, normOld) === 1) {
      const normSegs = splitLinesWithEol(normDisk);
      const matchStart = normDisk.indexOf(normOld);
      const matchEnd = matchStart + normOld.length;
      let startIdx = -1;
      let endIdx = -1;
      for (let i = 0; i < normSegs.length && i < diskSegs.length; i++) {
        const nStart = normSegs[i].start;
        const nEnd = nStart + normSegs[i].text.length + normSegs[i].eol.length;
        if (startIdx === -1 && matchStart >= nStart && (matchStart < nEnd || i === normSegs.length - 1)) {
          startIdx = diskSegs[i].start + (matchStart - nStart);
        }
        if (matchEnd >= nStart && matchEnd <= nEnd) {
          endIdx = diskSegs[i].start + Math.min(matchEnd - nStart, diskSegs[i].text.length + diskSegs[i].eol.length);
          break;
        }
      }
      if (startIdx >= 0 && endIdx > startIdx) {
        const exactSlice = diskText.slice(startIdx, endIdx);
        if (exactSlice && countLiteralOccurrences(diskText, exactSlice) === 1) {
          edit.oldText = exactSlice;
          if (diskUsesCrlf && !newText.includes("\r\n")) {
            edit.newText = newText.replace(/\n/g, "\r\n");
          } else if (!diskUsesCrlf && newText.includes("\r\n")) {
            edit.newText = newText.replace(/\r\n/g, "\n");
          }
          changed = true;
          continue;
        }
      }
    }

    // Cascade 2: unique contiguous trimmed-line block match.
    const endedWithNewline = /\r?\n$/.test(oldText);
    const oldLines = oldText.split(/\r?\n/);
    if (endedWithNewline) oldLines.pop();
    if (oldLines.length >= 1 && oldLines.some((l) => l.trim().length > 0)) {
      const matches: number[] = [];
      for (let s = 0; s <= diskSegs.length - oldLines.length; s++) {
        let ok = true;
        for (let k = 0; k < oldLines.length; k++) {
          if (diskSegs[s + k].text.trim() !== oldLines[k].trim()) {
            ok = false;
            break;
          }
        }
        if (ok) {
          matches.push(s);
          if (matches.length > 1) break;
        }
      }
      if (matches.length === 1) {
        const startSegIdx = matches[0];
        const endSegIdx = startSegIdx + oldLines.length - 1;
        const startByte = diskSegs[startSegIdx].start;
        const endByte =
          diskSegs[endSegIdx].start +
          diskSegs[endSegIdx].text.length +
          (endedWithNewline ? diskSegs[endSegIdx].eol.length : 0);
        const exactSlice = diskText.slice(startByte, endByte);
        if (exactSlice && countLiteralOccurrences(diskText, exactSlice) === 1) {
          const oldNonEmpty = oldLines.filter((l) => l.trim().length > 0);
          const diskNonEmpty = diskSegs
            .slice(startSegIdx, endSegIdx + 1)
            .map((seg) => seg.text)
            .filter((l) => l.trim().length > 0);
          edit.oldText = exactSlice;
          edit.newText = shiftBlockIndent(newText, oldNonEmpty, diskNonEmpty);
          changed = true;
          continue;
        }
      }
    }

    // Cascade 3: unique outer-whitespace trim match.
    const trimmedOld = oldText.trim();
    if (trimmedOld.length >= 8 && trimmedOld !== oldText && countLiteralOccurrences(diskText, trimmedOld) === 1) {
      edit.oldText = trimmedOld;
      const hadLeadingNl = /^\s*\n/.test(oldText) && /^\s*\n/.test(newText);
      const hadTrailingNl = /\n\s*$/.test(oldText) && /\n\s*$/.test(newText);
      if (hadLeadingNl || hadTrailingNl) {
        edit.newText = newText.trim();
      }
      changed = true;
      continue;
    }

    // Cascade 4: unique contiguous line-block match after single/double/backtick quote normalization.
    if (/['"`]/.test(oldText) && oldLines.length >= 1 && oldLines.some((l) => l.trim().length > 0)) {
      const normQuotes = (s: string): string => s.trim().replace(/['"`]/g, '"');
      const quoteMatches: number[] = [];
      for (let s = 0; s <= diskSegs.length - oldLines.length; s++) {
        let ok = true;
        for (let k = 0; k < oldLines.length; k++) {
          if (normQuotes(diskSegs[s + k].text) !== normQuotes(oldLines[k])) {
            ok = false;
            break;
          }
        }
        if (ok) {
          quoteMatches.push(s);
          if (quoteMatches.length > 1) break;
        }
      }
      if (quoteMatches.length === 1) {
        const startSegIdx = quoteMatches[0];
        const endSegIdx = startSegIdx + oldLines.length - 1;
        const startByte = diskSegs[startSegIdx].start;
        const endByte =
          diskSegs[endSegIdx].start +
          diskSegs[endSegIdx].text.length +
          (endedWithNewline ? diskSegs[endSegIdx].eol.length : 0);
        const exactSlice = diskText.slice(startByte, endByte);
        if (exactSlice && countLiteralOccurrences(diskText, exactSlice) === 1) {
          const oldNonEmpty = oldLines.filter((l) => l.trim().length > 0);
          const diskNonEmpty = diskSegs
            .slice(startSegIdx, endSegIdx + 1)
            .map((seg) => seg.text)
            .filter((l) => l.trim().length > 0);
          edit.oldText = exactSlice;
          edit.newText = shiftBlockIndent(newText, oldNonEmpty, diskNonEmpty);
          changed = true;
        }
      }
    }
  }

  return changed;
}

const SECRET_PATTERNS: { label: string; regex: RegExp }[] = [
  { label: "AWS Access Key ID", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "PEM Private Key", regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { label: "GitHub Token", regex: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { label: "API Secret Key", regex: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}\b/ },
];

/** Detect high-confidence hardcoded credentials before writing content to disk. */
export function detectHardcodedSecrets(text: string): string | null {
  if (!text) return null;
  for (const pat of SECRET_PATTERNS) {
    if (pat.regex.test(text)) {
      return pat.label;
    }
  }
  return null;
}

export interface FileLintResult {
  syntaxError: string | null;
  lintErrors: string[];
}

function runToolLines(cmd: string, args: string[], cwd: string): { ok: boolean; lines: string[]; raw: string } {
  try {
    execFileSync(cmd, args, {
      cwd,
      timeout: 5000,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, lines: [], raw: "" };
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      return { ok: true, lines: [], raw: "" };
    }
    const raw = String(err?.stdout || err?.stderr || err?.message || "Check failed").trim();
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    return { ok: false, lines, raw };
  }
}

/** Run lightweight syntax + fast semantic lint checks (ruff / oxlint) on a modified file. */
export function lintFileIssues(filePath: string, cwd: string): FileLintResult {
  const absPath = resolveWorkspacePath(filePath, cwd);
  if (!absPath || !fs.existsSync(absPath)) {
    return { syntaxError: null, lintErrors: [] };
  }
  const ext = path.extname(absPath).toLowerCase();
  let syntaxError: string | null = null;
  const lintErrors: string[] = [];

  if (ext === ".py") {
    const pyCheck = runToolLines("python3", ["-m", "py_compile", absPath], cwd);
    if (!pyCheck.ok) {
      syntaxError = pyCheck.raw.length > 600 ? `${pyCheck.raw.slice(0, 600)}...` : pyCheck.raw;
    }
    const ruffRes = runToolLines(
      "ruff",
      ["check", "--select", "E9,F63,F7,F82,F841,F401", "--no-cache", "--output-format", "concise", absPath],
      cwd,
    );
    if (!ruffRes.ok) {
      for (const line of ruffRes.lines) {
        if (!/^Found \d+ error/i.test(line) && !line.startsWith("[*]")) {
          lintErrors.push(line);
        }
      }
    }
  } else if (ext === ".js" || ext === ".mjs" || ext === ".cjs" || ext === ".ts" || ext === ".mts") {
    if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
      const nodeCheck = runToolLines("node", ["--check", absPath], cwd);
      if (!nodeCheck.ok) {
        syntaxError = nodeCheck.raw.length > 600 ? `${nodeCheck.raw.slice(0, 600)}...` : nodeCheck.raw;
      }
    }
    const oxlintCfg = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "configs", "oxlintrc-local.json");
    const oxlintArgs = fs.existsSync(oxlintCfg)
      ? ["--quiet", "-c", oxlintCfg, absPath]
      : ["--quiet", "-D", "no-undef", "-D", "no-unused-vars", absPath];
    const oxlintRes = runToolLines("oxlint", oxlintArgs, cwd);
    if (!oxlintRes.ok) {
      for (const line of oxlintRes.lines) {
        if (/^(?:×|!|x\s|error\b|\d+:\d+)/i.test(line) || line.includes(path.basename(absPath))) {
          lintErrors.push(line);
        }
      }
      if (lintErrors.length === 0 && oxlintRes.raw) {
        lintErrors.push(oxlintRes.raw.slice(0, 400));
      }
    }
  }

  return { syntaxError, lintErrors };
}

function defaultHasTimeoutBinary(): boolean {
  if (process.platform !== "darwin") return true;
  return (
    fs.existsSync("/opt/homebrew/bin/timeout") ||
    fs.existsSync("/usr/local/bin/timeout") ||
    fs.existsSync("/usr/bin/timeout")
  );
}

/** Strip missing GNU `timeout` prefix from macOS shell segments so bash does not exit 127. */
export function repairMacOsTimeoutCommand(cmd: string, hasTimeoutBin = defaultHasTimeoutBinary()): string {
  if (hasTimeoutBin || !cmd || !/\btimeout\b/.test(cmd)) return cmd;
  return cmd.replace(
    /(^|&&|\|\||;|\()\s*(?:command\s+)?timeout\s+(?:(?:-[a-zA-Z]|--[a-zA-Z0-9_-]+(?:=\S+)?)\s+(?:[^\s-]\S*\s+)?)*\d+(?:\.\d+)?[smhd]?\s+/g,
    (_m, sep: string) => (sep ? `${sep} ` : ""),
  );
}

/** Run lightweight compile-time syntax validation after Python or JS write/edit calls. */
export function checkSyntaxForFile(filePath: string, cwd: string): string | null {
  return lintFileIssues(filePath, cwd).syntaxError;
}

function isInsideGitRepo(cwd: string): boolean {
  try {
    execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd,
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

/** Locate the closest anchor line when `edit` cannot find an exact `oldText` match. */
export function findClosestEditLineHint(filePath: string, oldText: string, cwd: string): string | null {
  const absPath = resolveWorkspacePath(filePath, cwd);
  if (!absPath || !oldText) return null;
  let diskLines: string[];
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > MAX_REPAIR_FILE_BYTES) return null;
    diskLines = fs.readFileSync(absPath, "utf-8").split(/\r?\n/);
  } catch {
    return null;
  }

  const candidates = oldText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (candidates.length === 0) return null;
  const ordered = [
    ...candidates.filter((l) => l.length >= 5).sort((a, b) => b.length - a.length),
    ...candidates.filter((l) => l.length < 5),
  ];

  let bestLine = -1;
  for (const cand of ordered) {
    for (let i = 0; i < diskLines.length; i++) {
      if (diskLines[i].trim() === cand) {
        bestLine = i + 1;
        break;
      }
    }
    if (bestLine > 0) break;
  }

  if (bestLine === -1) {
    const anchor = ordered[0];
    const anchorTokens = anchor.toLowerCase().split(/\W+/).filter((t) => t.length >= 2);
    if (anchorTokens.length > 0) {
      let bestScore = 0;
      for (let i = 0; i < diskLines.length; i++) {
        const lower = diskLines[i].toLowerCase();
        if (!lower.trim()) continue;
        let hits = 0;
        for (const tok of anchorTokens) {
          if (lower.includes(tok)) hits += 1;
        }
        const score = hits / anchorTokens.length;
        if (score >= 0.6 && score > bestScore) {
          bestScore = score;
          bestLine = i + 1;
        }
      }
    }
  }

  const total = diskLines.length;
  const rewriteTip = total <= 150
    ? `File is only ${total} lines: use write(path, content) to replace it cleanly if escaping keeps failing.`
    : `Inspect around there with read(path, offset, limit=35) before retrying edit.`;
  if (bestLine > 0) {
    return `[Edit recovery hint: Closest matching line in ${path.basename(absPath)} (${total} lines) is near line ${bestLine}. ${rewriteTip}]`;
  }
  return `[Edit recovery hint: Text not found in ${path.basename(absPath)} (${total} lines). ${rewriteTip}]`;
}

export interface JsonClusterSkew {
  file: string;
  groupCount: number;
  maxGroupSize: number;
  totalItems: number;
}

const MAX_SKEW_SCAN_BYTES = 8 * 1024 * 1024;
const GROUP_ARRAY_KEYS = ["groups", "clusters", "buckets", "components"] as const;
const MEMBER_ARRAY_KEYS = ["records", "members", "constituents", "items", "rows"] as const;
const MEMBER_COUNT_KEYS = ["record_count", "count", "size"] as const;

/** Inspect recently written JSON cluster outputs for degenerate mega-clusters caused by low-cardinality joins. */
export function inspectJsonClusterSkew(
  cwd: string,
  minMtimeMs: number,
  isSlow: boolean,
): JsonClusterSkew | null {
  let entries: string[];
  try {
    entries = fs.readdirSync(cwd);
  } catch {
    return null;
  }

  let scanned = 0;
  for (const name of entries) {
    if (name.startsWith(".") || !name.endsWith(".json")) continue;
    const absPath = path.join(cwd, name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(absPath);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_SKEW_SCAN_BYTES) continue;
    if (stat.mtimeMs < minMtimeMs - 1000) continue;
    scanned += 1;
    if (scanned > 4) break;

    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(absPath, "utf-8"));
    } catch {
      continue;
    }

    let groups: unknown[] | null = null;
    if (Array.isArray(parsed)) {
      groups = parsed;
    } else if (parsed && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;
      for (const key of GROUP_ARRAY_KEYS) {
        if (Array.isArray(obj[key])) {
          groups = obj[key] as unknown[];
          break;
        }
      }
    }
    if (!groups || groups.length < 2) continue;

    let maxGroupSize = 0;
    let totalItems = 0;
    let sizedGroups = 0;
    for (const item of groups) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      let size = -1;
      for (const mk of MEMBER_ARRAY_KEYS) {
        if (Array.isArray(rec[mk])) {
          size = (rec[mk] as unknown[]).length;
          break;
        }
      }
      if (size < 0) {
        for (const ck of MEMBER_COUNT_KEYS) {
          if (typeof rec[ck] === "number" && Number.isFinite(rec[ck] as number)) {
            size = rec[ck] as number;
            break;
          }
        }
      }
      if (size >= 0) {
        sizedGroups += 1;
        totalItems += size;
        if (size > maxGroupSize) maxGroupSize = size;
      }
    }

    if (sizedGroups >= 2 && (maxGroupSize >= 100 || (isSlow && maxGroupSize >= 50))) {
      return { file: name, groupCount: sizedGroups, maxGroupSize, totalItems };
    }
  }
  return null;
}

const OUTER_RANGE_LEN_RE = /^\s*for\s+(\w+)\s+in\s+range\(\s*len\(\s*(\w+)\s*\)\s*\)\s*:/;
const MAX_PERF_HAZARDS = 4;
const MAX_PY_PERF_SCAN_BYTES = 256 * 1024;

/** Detect unguarded quadratic nested `range(len(x))` loops in Python files before execution. */
export function checkPythonPerfHazards(content: string): string[] {
  const lines = content.split(/\r?\n/);
  const hazards: string[] = [];
  const seenLines = new Set<number>();

  for (let i = 0; i < lines.length; i += 1) {
    const outer = lines[i].match(OUTER_RANGE_LEN_RE);
    if (!outer) continue;
    const [, iVar, seqVar] = outer;
    const innerRe = new RegExp(
      `^\\s*for\\s+(\\w+)\\s+in\\s+range\\(\\s*${iVar}\\s*\\+\\s*1\\s*,\\s*len\\(\\s*${seqVar}\\s*\\)\\s*\\)\\s*:`,
    );
    const maxJ = Math.min(lines.length - 1, i + 6);
    let innerLine = -1;
    for (let j = i + 1; j <= maxJ; j += 1) {
      if (innerRe.test(lines[j])) {
        innerLine = j;
        break;
      }
    }
    if (innerLine < 0) continue;

    const guardRe = new RegExp(
      `len\\(\\s*${seqVar}\\s*\\)\\s*(?:>|>=|<|<=)|\\b${seqVar}\\s*\\[\\s*:\\s*(?:\\d+|[A-Z_][A-Z0-9_]*)\\s*\\]|min\\(\\s*(?:(?:\\d+|[A-Z_][A-Z0-9_]*)\\s*,\\s*)?len\\(\\s*${seqVar}\\s*\\)`,
    );
    const contextStart = Math.max(0, i - 15);
    const guardWindow = lines.slice(contextStart, i + 1).join("\n");
    if (guardRe.test(guardWindow)) continue;
    const lenAliasMatch = guardWindow.match(new RegExp(`\\b(\\w+)\\s*=\\s*len\\(\\s*${seqVar}\\s*\\)`));
    if (lenAliasMatch && new RegExp(`\\b${lenAliasMatch[1]}\\s*(?:>|>=|<|<=)`).test(guardWindow)) {
      continue;
    }

    if (seenLines.has(i)) continue;
    seenLines.add(i);

    const bodyWindow = lines.slice(innerLine + 1, Math.min(lines.length, innerLine + 11)).join("\n");
    if (/\bunion\w*\s*\(/i.test(bodyWindow)) {
      hazards.push(
        `Line ${i + 1}: unguarded O(K^2) union-find loop over '${seqVar}'. Union in O(K) with 'for m in ${seqVar}[1:]: union(${seqVar}[0], m)' and skip blocks with len(${seqVar}) > 50.`,
      );
    } else {
      hazards.push(
        `Line ${i + 1}: unguarded O(K^2) pairwise loop over '${seqVar}'. Guard block/group size (for example 'if len(${seqVar}) > 50: continue' or slice '${seqVar}[:50]') before nested pair loops.`,
      );
    }
    if (hazards.length >= MAX_PERF_HAZARDS) break;
  }

  return hazards;
}

/** Dedupe static perf-hazard warnings per file + line-number-independent signature so bounded loops do not nag repeatedly. */
export function shouldEmitPerfHazard(
  seenMap: Map<string, string>,
  filePath: string,
  hazards: string[],
): boolean {
  const key = String(filePath || "").trim().replace(/^\.\//, "");
  if (!key) return hazards.length > 0;
  if (hazards.length === 0) {
    seenMap.delete(key);
    return false;
  }
  const sig = hazards.map((h) => h.replace(/^Line \d+:\s*/, "")).join("|");
  if (seenMap.get(key) === sig) {
    return false;
  }
  seenMap.set(key, sig);
  return true;
}

export default function localContextGuardExtension(pi: ExtensionAPI) {
  let consecutiveErrors = 0;
  let lastErrorSignature = "";
  let lastCallSignature = "";
  let consecutiveSameCall = 0;
  let consecutivePythonProbes = 0;
  let consecutiveShellReadProbes = 0;
  let consecutiveVerifyScriptErrors = 0;
  let consecutiveAgentBrowserEvals = 0;
  let slowBashCount = 0;
  let consecutiveShortBash = 0;
  let consecutiveNoopShell = 0;
  let noopShellSinceProgress = 0;
  let consecutiveLoopBlocks = 0;
  let piVerifyUiRan = false;
  let hadToolCallsInSession = false;
  let consecutivePrematureRetries = 0;
  let consecutiveThinkingLoopRetries = 0;
  let compactionsSinceProgress = 0;
  let lastAssistantThinking = "";
  let clonedThinkingStreak = 0;
  let lastUiSourceEdit: { file: string; mtimeMs: number } | null = null;
  let lastAssistantSnapshot: Omit<AssistantTurnSnapshot, "hadToolCallsInSession"> | null = null;
  const bashStartTimes = new Map<string, number>();
  const baselineLintCounts = new Map<string, number>();
  const fileFailureStreak = new Map<string, number>();
  const fileReadCounts = new Map<string, number>();
  const fileModifyCounts = new Map<string, number>();
  const cliFamilyCounts = new Map<string, number>();
  const errorClassCounts = new Map<string, number>();
  const seenPerfHazards = new Map<string, string>();
  const recentCallSignatures: string[] = [];
  const recentToolBlockFlags: boolean[] = [];
  const seenReadOnlySigs = new Set<string>();
  const recentFailedActions: string[] = [];
  const workspaceScratchFiles = new Set<string>();
  const openBrowserSessions = new Set<string>();

  function recordFailedAction(label: string): void {
    const clean = String(label || "").trim().replace(/\s+/g, " ").slice(0, 80);
    if (!clean) return;
    const idx = recentFailedActions.indexOf(clean);
    if (idx !== -1) recentFailedActions.splice(idx, 1);
    recentFailedActions.push(clean);
    if (recentFailedActions.length > 6) {
      recentFailedActions.shift();
    }
  }

  function pushToolBlockFlag(blocked: boolean): void {
    recentToolBlockFlags.push(blocked);
    if (recentToolBlockFlags.length > 10) {
      recentToolBlockFlags.shift();
    }
  }

  function setLoopRecoverySignal(kind: string, forceTextExit = false): void {
    (
      globalThis as typeof globalThis & {
        __piLocalLoopRecoverySignal?: { kind: string; ts: number; forceTextExit?: boolean };
      }
    ).__piLocalLoopRecoverySignal = { kind, ts: Date.now(), forceTextExit };
  }

  function resetAllCounters(): void {
    consecutiveErrors = 0;
    lastErrorSignature = "";
    lastCallSignature = "";
    consecutiveSameCall = 0;
    recentCallSignatures.length = 0;
    recentToolBlockFlags.length = 0;
    seenReadOnlySigs.clear();
    recentFailedActions.length = 0;
    consecutivePythonProbes = 0;
    consecutiveShellReadProbes = 0;
    consecutiveVerifyScriptErrors = 0;
    consecutiveAgentBrowserEvals = 0;
    slowBashCount = 0;
    consecutiveShortBash = 0;
    consecutiveNoopShell = 0;
    noopShellSinceProgress = 0;
    consecutiveLoopBlocks = 0;
    piVerifyUiRan = false;
    (globalThis as typeof globalThis & { __piLocalCircuitBreakerTripped?: boolean }).__piLocalCircuitBreakerTripped = false;
    (globalThis as typeof globalThis & { __piLocalLoopRecoverySignal?: unknown }).__piLocalLoopRecoverySignal =
      undefined;
    consecutivePrematureRetries = 0;
    consecutiveThinkingLoopRetries = 0;
    compactionsSinceProgress = 0;
    lastAssistantThinking = "";
    clonedThinkingStreak = 0;
    lastUiSourceEdit = null;
    lastAssistantSnapshot = null;
    bashStartTimes.clear();
    baselineLintCounts.clear();
    fileFailureStreak.clear();
    fileReadCounts.clear();
    fileModifyCounts.clear();
    cliFamilyCounts.clear();
    errorClassCounts.clear();
    seenPerfHazards.clear();
    workspaceScratchFiles.clear();
  }

  function handleLoopBlock(
    ctx: { ui?: { notify?: (msg: string, type?: string) => void }; abort?: () => void } | undefined,
    traceEvent: string,
    details: Record<string, unknown>,
    reason: string,
  ): { block: true; reason: string } {
    consecutiveLoopBlocks += 1;
    pushToolBlockFlag(true);
    recordFailedAction(`${traceEvent}${details.tool ? `:${String(details.tool)}` : ""}`);
    const windowHits = recentToolBlockFlags.filter(Boolean).length;
    appendLocalTrace("local-context-guard", traceEvent, details);
    if (evaluateWindowedLoopBreaker(recentToolBlockFlags, consecutiveLoopBlocks)) {
      setLoopRecoverySignal("loop_block", false);
      (globalThis as typeof globalThis & { __piLocalCircuitBreakerTripped?: boolean }).__piLocalCircuitBreakerTripped = true;
      appendLocalTrace("local-context-guard", "loop_circuit_breaker", {
        streak: consecutiveLoopBlocks,
        windowHits,
        trigger: traceEvent,
      });
      ctx?.ui?.notify?.(
        `Loop circuit breaker tripped after ${consecutiveLoopBlocks} blocked loop calls (${traceEvent}). Aborting runaway turn.`,
        "warning",
      );
      ctx?.abort?.();
      return {
        block: true,
        reason:
          "Loop circuit breaker tripped after repeated blocked loop calls. Stopping this runaway turn so the user can steer or reset context with /new.",
      };
    }
    const nearLimit =
      LOOP_CIRCUIT_BREAKER_LIMIT > 1 &&
      (consecutiveLoopBlocks === LOOP_CIRCUIT_BREAKER_LIMIT - 1 ||
        windowHits === LOOP_CIRCUIT_BREAKER_LIMIT - 1);
    setLoopRecoverySignal("loop_block", nearLimit);
    return { block: true, reason };
  }

  pi.on("session_start", () => {
    resetAllCounters();
    hadToolCallsInSession = false;
    openBrowserSessions.clear();
  });

  pi.on("input", () => {
    resetAllCounters();
  });

  // Run auto-repairs before Pi schema validation and track assistant completion state.
  pi.on("message_end", (event, ctx) => {
    const msg = event.message as { role?: string; stopReason?: string; content?: unknown[] } | undefined;
    if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) return;

    let repaired = false;
    let toolCallCount = 0;
    let thinkingChars = 0;
    const thinkingParts: string[] = [];
    const textParts: string[] = [];

    for (const part of msg.content) {
      if (!part || typeof part !== "object" || Array.isArray(part)) continue;
      const item = part as { type?: string; text?: string; thinking?: string; name?: string; arguments?: unknown };
      if (item.type === "thinking" && typeof item.thinking === "string") {
        thinkingChars += item.thinking.length;
        thinkingParts.push(item.thinking);
        continue;
      }
      if (item.type === "text" && typeof item.text === "string") {
        textParts.push(item.text);
        continue;
      }
      if (item.type !== "toolCall") continue;
      toolCallCount += 1;
      if (repairMisnamedCliToolCall(item)) {
        repaired = true;
        appendLocalTrace("local-context-guard", "tool_repair", { tool: "bash", kind: "pi_verify_ui_alias" });
        continue;
      }
      if (!item.arguments || typeof item.arguments !== "object" || Array.isArray(item.arguments)) {
        continue;
      }
      const args = item.arguments as Record<string, unknown>;
      if (item.name === "edit") {
        if (repairEditArguments(args, ctx.cwd)) {
          repaired = true;
          appendLocalTrace("local-context-guard", "tool_repair", { tool: "edit", path: String(args.path ?? args.file_path ?? "") });
        }
      } else if (item.name === "bash" && typeof args.command === "string") {
        const nextCmd = repairMacOsTimeoutCommand(args.command);
        if (nextCmd !== args.command) {
          args.command = nextCmd;
          repaired = true;
          appendLocalTrace("local-context-guard", "tool_repair", { tool: "bash", kind: "strip_timeout" });
        }
      }
    }

    const visibleText = textParts.join("\n");
    const currThinking = thinkingParts.join("\n");

    if (currThinking.length >= 200 && isClonedThinkingBlock(lastAssistantThinking, currThinking)) {
      clonedThinkingStreak += 1;
      setLoopRecoverySignal("cloned_thinking", clonedThinkingStreak === 2);
      appendLocalTrace("local-context-guard", "cloned_thinking_detected", {
        streak: clonedThinkingStreak,
        chars: currThinking.length,
      });
      if (clonedThinkingStreak >= 3) {
        (globalThis as typeof globalThis & { __piLocalCircuitBreakerTripped?: boolean }).__piLocalCircuitBreakerTripped = true;
        appendLocalTrace("local-context-guard", "cloned_thinking_circuit_breaker", {
          streak: clonedThinkingStreak,
        });
        ctx?.ui?.notify?.(
          `Loop circuit breaker tripped after ${clonedThinkingStreak} cloned thinking blocks. Aborting runaway turn.`,
          "warning",
        );
        ctx?.abort?.();
      }
    } else if (currThinking.length > 0) {
      clonedThinkingStreak = 0;
      lastAssistantThinking = currThinking;
    }

    if (msg.stopReason === "stop" && visibleText.trim().length > 0 && toolCallCount === 0) {
      consecutiveThinkingLoopRetries = 0;
    }

    lastAssistantSnapshot = {
      stopReason: msg.stopReason,
      toolCallCount,
      visibleText,
      thinkingChars,
      thinkingText: currThinking,
    };

    return repaired ? { message: event.message as any } : undefined;
  });

  pi.on("tool_call", (event, ctx) => {
    const toolName = String(event.toolName || "");
    hadToolCallsInSession = true;
    if (toolName === "phase_handoff") {
      return;
    }
    const callId = String((event as { toolCallId?: string }).toolCallId || "last");
    if (toolName === "bash") {
      bashStartTimes.set(callId, Date.now());
    }
    const input = event.input as Record<string, unknown> | undefined;

    if (toolName === "write" || toolName === "edit") {
      if (process.env.PI_LOCAL_ALLOW_SECRETS !== "1") {
        const textsToScan: string[] = [];
        if (toolName === "write" && typeof input?.content === "string") {
          textsToScan.push(input.content);
        } else if (toolName === "edit" && input) {
          if (typeof input.newText === "string") textsToScan.push(input.newText);
          if (Array.isArray(input.edits)) {
            for (const entry of input.edits) {
              if (entry && typeof entry === "object") {
                const rec = entry as Record<string, unknown>;
                if (typeof rec.newText === "string") textsToScan.push(rec.newText);
                if (typeof rec.text === "string") textsToScan.push(rec.text);
                if (Array.isArray(rec.lines)) textsToScan.push(rec.lines.join("\n"));
              }
            }
          }
        }
        for (const candidate of textsToScan) {
          const foundSecret = detectHardcodedSecrets(candidate);
          if (foundSecret) {
            appendLocalTrace("local-context-guard", "secret_blocked", { tool: toolName, label: foundSecret });
            return {
              block: true,
              reason: `Security guard: blocked hardcoded ${foundSecret} before writing to disk. Read secrets from environment variables instead (or set PI_LOCAL_ALLOW_SECRETS=1 if intentional).`,
            };
          }
        }
      }

      const targetPath = String(input?.path ?? input?.file_path ?? input?.file ?? "");
      const churnBlock = checkFileChurnBlock(fileModifyCounts, targetPath);
      if (churnBlock) {
        return handleLoopBlock(
          ctx,
          "file_churn_blocked",
          churnBlock,
          churnBlock.isVerifyHelper
            ? `Churn guard: modified verification helper '${path.basename(churnBlock.path)}' ${churnBlock.count} times (limit ${churnBlock.limit}). Stop rewriting the test script: read and fix the underlying app/UI deliverable directly, or move to the next deliverable.`
            : `Churn guard: modified '${path.basename(churnBlock.path)}' ${churnBlock.count} times in one session (limit ${churnBlock.limit}). Step back, record status in notes.md, and advance to the next deliverable or handoff.`,
        );
      }
      if (targetPath && ctx?.cwd) {
        baselineLintCounts.set(callId, lintFileIssues(targetPath, ctx.cwd).lintErrors.length);
      }
    }

    if (toolName === "bash") {
      const cmd = typeof input?.command === "string" ? input.command : "";
      const cliBlock = checkCliLoopBlock(cliFamilyCounts, cmd);
      if (cliBlock) {
        return handleLoopBlock(
          ctx,
          "cli_loop_blocked",
          cliBlock,
          `CLI loop guard: called '${cliBlock.family}' ${cliBlock.count} times in this session (limit ${cliBlock.limit}). Stop turn-by-turn UI/CLI polling; read/fix the source deliverable directly or move to the next deliverable.`,
        );
      }
    }
    let pendingCallSig: string | null = null;
    if (isNoopShellCommand(toolName, input)) {
      consecutiveNoopShell += 1;
      noopShellSinceProgress += 1;
      if (consecutiveNoopShell >= 2 || noopShellSinceProgress >= 3) {
        return handleLoopBlock(
          ctx,
          "noop_shell_blocked",
          {
            streak: consecutiveNoopShell,
            sinceProgress: noopShellSinceProgress,
          },
          "Loop guard: blocked repeated no-op shell command (echo/printf/true). Execute your next real read, edit, write, or verification command immediately.",
        );
      }
    } else {
      consecutiveNoopShell = 0;
      const sig = summarizeCallSignature(toolName, input);
      if (sig === lastCallSignature) {
        consecutiveSameCall += 1;
      } else {
        lastCallSignature = sig;
        consecutiveSameCall = 1;
      }
      if (consecutiveSameCall >= 3) {
        return handleLoopBlock(
          ctx,
          "duplicate_call_blocked",
          { tool: toolName, streak: consecutiveSameCall },
          "Loop guard: this exact tool call already ran twice with the same arguments. Do not repeat it again. Use the results you already have, move to the next deliverable, or update notes.md and call phase_handoff.",
        );
      }
      const cycle = detectPeriodicToolCycle([...recentCallSignatures, sig]);
      if (cycle) {
        return handleLoopBlock(
          ctx,
          "cycle_loop_blocked",
          {
            tool: toolName,
            period: cycle.period,
            repeats: cycle.repeats,
          },
          `Loop guard: detected repeating ${cycle.period}-step tool call cycle (${cycle.repeats}x identical sequence). Stop repeating these commands; act on the output you already have using read(path, offset, limit), edit, or write, or advance to the next step.`,
        );
      }
      pendingCallSig = sig;
    }

    if (isTmpScratchScriptWrite(toolName, input)) {
      if (consecutiveSameCall >= 2) {
        return handleLoopBlock(
          ctx,
          "tmp_scratch_loop_blocked",
          { tool: toolName, streak: consecutiveSameCall },
          "Local tool guard: do not write scratch scripts into /tmp. Write files in the current working directory with write(path, content) (for UI checks, e.g. write('check_ui.js', ...) and run `pi-verify-ui --dom /ABS/PATH/file.html --eval-js check_ui.js`).",
        );
      }
      pushToolBlockFlag(true);
      return {
        block: true,
        reason:
          "Local tool guard: do not write scratch scripts into /tmp. Write files in the current working directory with write(path, content) (for UI checks, e.g. write('check_ui.js', ...) and run `pi-verify-ui --dom /ABS/PATH/file.html --eval-js check_ui.js`).",
      };
    }

    if (isRootFilesystemFind(toolName, input)) {
      appendLocalTrace("local-context-guard", "root_find_blocked", {});
      return {
        block: true,
        reason:
          "Local tool guard: blocked slow root filesystem scan ('find / ...'). Use `command -v pi-verify-ui` (preinstalled in PATH at ~/.local/bin/pi-verify-ui) or restrict `find` to `.`.",
      };
    }

    const scratchName = isWorkspaceScratchScript(toolName, input);
    if (scratchName && workspaceScratchFiles.size >= 2 && !workspaceScratchFiles.has(scratchName)) {
      appendLocalTrace("local-context-guard", "scratch_blocked", {
        file: scratchName,
        existing: Array.from(workspaceScratchFiles),
      });
      return {
        block: true,
        reason: `Local tool guard: blocked throwaway scratch script '${scratchName}' (${workspaceScratchFiles.size} already created: ${Array.from(workspaceScratchFiles).join(", ")}). Reuse one existing script or write the next real workspace deliverable directly.`,
      };
    }

    if (isPythonInlineProbe(toolName, input)) {
      const cmdLen = typeof input?.command === "string" ? input.command.length : 0;
      if (cmdLen >= HARD_PYTHON_INLINE_CHARS) {
        return {
          block: true,
          reason:
            `Local tool guard: blocked large inline python3 -c script (>= 800 chars). Put reusable logic into a .py file with write(path, content), or patch existing files with edit(${getEditToolExample()}).`,
        };
      }
      if (consecutivePythonProbes >= HARD_PYTHON_PROBE_STREAK) {
        return handleLoopBlock(
          ctx,
          "python_probe_loop_blocked",
          { streak: consecutivePythonProbes },
          "Local tool guard: blocked excessive consecutive inline python3 -c probes. Stop exploratory probing and write your next workspace deliverable (.py script or notes.md) using write(path, content).",
        );
      }
    }

    if (isHardBlockedHeredocCommand(toolName, input)) {
      if (consecutiveSameCall >= 2) {
        return handleLoopBlock(
          ctx,
          "heredoc_loop_blocked",
          { streak: consecutiveSameCall },
          `Loop guard + heredoc guard: you already tried this blocked heredoc. Stop calling bash for this write. Call edit(${getEditToolExample()}) to update an existing file or write(path, content) for a new file.`,
        );
      }
      pushToolBlockFlag(true);
      return {
        block: true,
        reason:
          `Local tool guard: blocked large multi-line bash heredoc (>= 1000 chars). Use write(path, content) for new files or edit(${getEditToolExample()}) to update existing files.`,
      };
    }

    consecutivePrematureRetries = 0;
    consecutiveThinkingLoopRetries = 0;
    pushToolBlockFlag(false);
    if (pendingCallSig) {
      const isMutationTool =
        toolName === "write" || toolName === "edit" || toolName === "python" || toolName === "code";
      const isNewReadOnlyCall = !seenReadOnlySigs.has(pendingCallSig);
      if (isMutationTool || isNewReadOnlyCall) {
        consecutiveLoopBlocks = 0;
        (globalThis as typeof globalThis & { __piLocalCircuitBreakerTripped?: boolean }).__piLocalCircuitBreakerTripped = false;
      }
      if (isMutationTool) {
        compactionsSinceProgress = 0;
      }
      if (!isMutationTool) {
        seenReadOnlySigs.add(pendingCallSig);
      }
      recentCallSignatures.push(pendingCallSig);
      if (recentCallSignatures.length > 24) {
        recentCallSignatures.shift();
      }
    }
    if (
      toolName === "write" ||
      toolName === "edit" ||
      toolName === "python" ||
      toolName === "code" ||
      (toolName === "bash" &&
        typeof input?.command === "string" &&
        (/\bpi-verify-ui\b/.test(input.command) ||
          (!isPythonInlineProbe(toolName, input) && /\b(?:python3?|node)\b/.test(input.command))))
    ) {
      noopShellSinceProgress = 0;
    }
  });

  pi.on("tool_result", (event, ctx) => {
    const toolName = String(event.toolName || "");
    if (toolName === "phase_handoff") {
      consecutivePythonProbes = 0;
      consecutiveShellReadProbes = 0;
      consecutiveAgentBrowserEvals = 0;
      return;
    }

    if (isPythonInlineProbe(toolName, event.input)) {
      consecutivePythonProbes += 1;
      consecutiveShellReadProbes = 0;
      consecutiveAgentBrowserEvals = 0;
    } else if (isShellReadProbe(toolName, event.input)) {
      consecutiveShellReadProbes += 1;
      consecutivePythonProbes = 0;
      consecutiveAgentBrowserEvals = 0;
    } else if (
      (toolName === "write" || toolName === "edit" || toolName === "read" || toolName === "bash") &&
      !isNoopShellCommand(toolName, event.input)
    ) {
      consecutivePythonProbes = 0;
      consecutiveShellReadProbes = 0;
      if (toolName !== "bash") {
        consecutiveAgentBrowserEvals = 0;
      }
    }

    const hints: string[] = [];
    if (!event.isError) {
      const scratchWritten = isWorkspaceScratchScript(toolName, event.input);
      if (scratchWritten) {
        workspaceScratchFiles.add(scratchWritten);
        if (workspaceScratchFiles.size === 2) {
          hints.push(
            `[Workspace hygiene hint: Already created 2 throwaway scripts (${Array.from(workspaceScratchFiles).join(", ")}). Update one existing script or write the real deliverable instead of spawning more _explore/_probe files.]`,
          );
        }
      }
    }

    if (toolName === "read" && !event.isError) {
      const readPath = String(event.input?.path ?? event.input?.file_path ?? "").trim();
      if (readPath) {
        const prevReads = (fileReadCounts.get(readPath) ?? 0) + 1;
        fileReadCounts.set(readPath, prevReads);
        if (prevReads >= 4 && (prevReads - 4) % 3 === 0) {
          hints.push(
            `[Read efficiency hint: Read ${path.basename(readPath)} ${prevReads} times. Use pi-outline or read one larger offset/limit slice and save key line anchors in notes.md.]`,
          );
        }
      }
    }

    if (isLargeHeredocCommand(toolName, event.input)) {
      hints.push(
        "[Local tool hint: Avoid multi-line bash heredocs. Put scripts in .py files using write or edit so you do not burn output tokens rewriting inline code.]",
      );
    }

    if (
      INLINE_PROBE_STREAK_WARN > 0 &&
      consecutivePythonProbes >= INLINE_PROBE_STREAK_WARN &&
      consecutivePythonProbes % INLINE_PROBE_STREAK_WARN === 0
    ) {
      hints.push(
        `[Local efficiency hint: ${consecutivePythonProbes} consecutive inline python3 -c probes. Batch remaining checks into 1 short script or move straight to writing/updating deliverables with write/edit.]`,
      );
    }

    if (
      INLINE_PROBE_STREAK_WARN > 0 &&
      consecutiveShellReadProbes >= INLINE_PROBE_STREAK_WARN &&
      consecutiveShellReadProbes % INLINE_PROBE_STREAK_WARN === 0
    ) {
      hints.push(
        `[Local efficiency hint: ${consecutiveShellReadProbes} consecutive bash cat/head/tail/sed reads. Prefer read(path, offset, limit) or edit(${getEditToolExample()}) instead of chaining shell reads.]`,
      );
    }

    if (consecutiveSameCall === 2) {
      hints.push(
        "[Loop guard: exact duplicate tool call (2nd time in a row). Do not run this same command again. Move to the next step or update notes.md and call phase_handoff.]",
      );
    }

    if (event.isError) {
      consecutiveErrors += 1;
      updateEscalationSignal("error");
      appendLocalTrace("local-context-guard", "tool_error", { tool: toolName, streak: consecutiveErrors });
      const errCmd =
        toolName === "bash" && typeof event.input?.command === "string"
          ? event.input.command.trim().slice(0, 50)
          : String(event.input?.path ?? event.input?.file_path ?? "");
      if (consecutiveErrors >= 2 || errCmd) {
        recordFailedAction(`${toolName}${errCmd ? `(${errCmd})` : ""}`);
      }
      const sig = summarizeCallSignature(toolName, event.input);
      const repeatedExact = sig === lastErrorSignature;
      lastErrorSignature = sig;

      if (repeatedExact && consecutiveSameCall !== 2) {
        hints.push(
          "[Tool recovery hint: Exact duplicate failing call detected. Change approach instead of repeating the same command or arguments.]",
        );
      } else if (!repeatedExact && consecutiveErrors >= 2) {
        hints.push(
          `[Tool recovery hint: ${consecutiveErrors} consecutive tool failures. Pause, read the exact error line or file schema with a short command, and fix the root cause before retrying.]`,
        );
      }
    } else {
      consecutiveErrors = 0;
      lastErrorSignature = "";
    }

    const content = Array.isArray(event.content) ? event.content : [];
    const textBlocks: TextContent[] = [];
    const nonTextBlocks: ImageContent[] = [];
    for (const block of content) {
      if (block && block.type === "text") {
        textBlocks.push(block);
      } else if (block && block.type === "image") {
        nonTextBlocks.push(block);
      }
    }

    const fullText = textBlocks.map((block) => block.text).join("\n");
    const lineCount = fullText ? fullText.split(/\r?\n/).length : 0;

    if (event.isError) {
      const errClass = normalizeErrorClass(toolName, fullText);
      if (errClass) {
        const errCount = (errorClassCounts.get(errClass) ?? 0) + 1;
        errorClassCounts.set(errClass, errCount);
        if (errCount >= 3 && (errCount - 3) % 2 === 0) {
          appendLocalTrace("local-context-guard", "error_pivot_hint", {
            tool: toolName,
            errClass,
            count: errCount,
          });
          hints.push(
            `[Strategy pivot hint: Same ${toolName} error pattern occurred ${errCount} times in this session. Stop making minor tweaks to the same failing approach; step back, inspect the root cause directly, or switch to a simpler method.]`,
          );
        }
      }
    }

    const callId = String((event as { toolCallId?: string }).toolCallId || "last");
    const baseLintCount = baselineLintCounts.get(callId) ?? 0;
    baselineLintCounts.delete(callId);

    if (toolName === "write" || toolName === "edit") {
      const targetPath = String(event.input?.path ?? event.input?.file_path ?? event.input?.file ?? "");
      if (targetPath) {
        const churn = evaluateFileModifyChurn(fileModifyCounts, targetPath);
        if (churn?.shouldNudge) {
          appendLocalTrace("local-context-guard", "file_churn", {
            path: churn.path,
            count: churn.count,
          });
          hints.push(
            `[Edit churn hint: Modified ${path.basename(churn.path)} ${churn.count} times in this session. Stop micro-iterating on the same file: batch remaining edits, record any blocker in notes.md, or advance to the next deliverable.]`,
          );
        }
      }
      if (event.isError && targetPath) {
        const prevStreak = (fileFailureStreak.get(targetPath) ?? 0) + 1;
        fileFailureStreak.set(targetPath, prevStreak);
        if (prevStreak >= 3 && isInsideGitRepo(ctx.cwd)) {
          appendLocalTrace("local-context-guard", "git_rollback_hint", { path: targetPath, streak: prevStreak });
          hints.push(
            `[Git recovery hint: ${prevStreak} consecutive edit/lint regressions on ${targetPath}. Inspect changes with bash('git diff -- ${targetPath}') or restore cleanly with bash('git checkout -- ${targetPath}') if the file drifted.]`,
          );
        }
      } else if (!event.isError) {
        const lintRes = lintFileIssues(targetPath, ctx.cwd);
        const newLintCount = Math.max(0, lintRes.lintErrors.length - baseLintCount);
        if (lintRes.syntaxError || newLintCount > 0) {
          updateEscalationSignal("error");
          const prevStreak = (fileFailureStreak.get(targetPath) ?? 0) + 1;
          fileFailureStreak.set(targetPath, prevStreak);
          appendLocalTrace("local-context-guard", "lint_delta", {
            path: targetPath,
            syntaxError: Boolean(lintRes.syntaxError),
            newLintCount,
            totalLintCount: lintRes.lintErrors.length,
          });
          const parts: string[] = [];
          if (lintRes.syntaxError) {
            parts.push(`Syntax error:\n${lintRes.syntaxError}`);
          }
          if (newLintCount > 0) {
            parts.push(
              `New semantic lint issues (${newLintCount} added, ${lintRes.lintErrors.length} total):\n${lintRes.lintErrors.slice(0, 8).join("\n")}`,
            );
          }
          hints.push(
            `[ACTION REQUIRED: Your ${toolName} on ${targetPath} introduced error(s):\n${parts.join("\n")}\nFix these immediately before running or moving on.]`,
          );
          if (prevStreak >= 3 && isInsideGitRepo(ctx.cwd)) {
            appendLocalTrace("local-context-guard", "git_rollback_hint", { path: targetPath, streak: prevStreak });
            hints.push(
              `[Git recovery hint: ${prevStreak} consecutive edit/lint regressions on ${targetPath}. Run bash('git checkout -- ${targetPath}') if you want to restart cleanly from the last commit.]`,
            );
          }
        } else {
          updateEscalationSignal("clean");
          if (targetPath) fileFailureStreak.delete(targetPath);
        }
        if (targetPath && /\.(?:css|html?|js|mjs|cjs|ts)$/i.test(targetPath) && !isVerifyHelperFile(targetPath)) {
          try {
            const absTarget = resolveWorkspacePath(targetPath, ctx.cwd);
            if (absTarget && fs.existsSync(absTarget)) {
              lastUiSourceEdit = {
                file: path.basename(absTarget),
                mtimeMs: fs.statSync(absTarget).mtimeMs,
              };
            }
          } catch {
            // Ignore stat failures on transient paths.
          }
          for (const trackedPath of Array.from(fileModifyCounts.keys())) {
            if (isVerifyHelperFile(trackedPath)) {
              fileModifyCounts.delete(trackedPath);
            }
          }
        }
        if (targetPath && targetPath.toLowerCase().endsWith(".py")) {
          try {
            const absPy = path.isAbsolute(targetPath) ? targetPath : path.resolve(ctx.cwd, targetPath);
            const st = fs.statSync(absPy);
            if (st.isFile() && st.size > 0 && st.size <= MAX_PY_PERF_SCAN_BYTES) {
              const hazards = checkPythonPerfHazards(fs.readFileSync(absPy, "utf-8"));
              if (shouldEmitPerfHazard(seenPerfHazards, targetPath, hazards)) {
                appendLocalTrace("local-context-guard", "perf_hazard", { path: targetPath, count: hazards.length });
                hints.push(
                  `[ACTION REQUIRED: Static O(K^2) performance hazard(s) in ${targetPath}:\n${hazards.join("\n")}\nFix these guards and remove any low-cardinality union-find keys before running this script.]`,
                );
              }
            }
          } catch {
            // Ignore unreadable file errors during static perf checks.
          }
        }
      }
    } else if (!event.isError) {
      updateEscalationSignal("clean");
    }

    if (toolName === "bash") {
      const cmd = typeof event.input?.command === "string" ? event.input.command : "";
      const callKey = String((event as { toolCallId?: string }).toolCallId || "last");
      const startedAt = bashStartTimes.get(callKey);
      bashStartTimes.delete(callKey);
      let isSlow = false;
      if (startedAt !== undefined) {
        const elapsedMs = Date.now() - startedAt;
        if (SLOW_BASH_MS > 0 && elapsedMs >= SLOW_BASH_MS) {
          isSlow = true;
          slowBashCount += 1;
          appendLocalTrace("local-context-guard", "bash_slow", { elapsedMs, slowBashCount });
          const secs = Math.round(elapsedMs / 1000);
          if (slowBashCount >= 2) {
            hints.push(
              `[ACTION REQUIRED: Repeated slow bash command (${secs}s, #${slowBashCount}). Stop waiting through 120-300s timeouts: check for infinite while loops (such as Union-Find parent cycles without resolving roots / ra == rb) as well as O(K^2) loops or mega-clusters, then diagnose with a 20s timeout and stage printouts.]`,
            );
          } else {
            hints.push(
              `[Runtime efficiency hint: That bash command took ${secs}s. Check for infinite while loops (e.g., Union-Find parent cycles), O(K^2) loops, unindexed joins, or mega-clusters, and cap diagnostic reruns with a 20s timeout plus stage printouts.]`,
            );
          }
        }
        if (!event.isError) {
          const skew = inspectJsonClusterSkew(ctx.cwd, startedAt, isSlow);
          if (skew) {
            appendLocalTrace("local-context-guard", "cluster_skew", skew);
            hints.push(
              `[ACTION REQUIRED: Degenerate cluster skew detected in ${skew.file}: largest group has ${skew.maxGroupSize} items across ${skew.groupCount} groups (${skew.totalItems} total). A mega-cluster indicates joining or union-finding on a low-cardinality, default, or incomplete key (such as status, type, flag, or street-less address). Inspect the top groups, exclude low-cardinality keys, and re-run.]`,
            );
          }
        }
      }

      if (!event.isError) {
        const inPlaceTarget = extractBashInPlaceEditTarget(cmd);
        if (inPlaceTarget) {
          appendLocalTrace("local-context-guard", "bash_in_place_edit", { target: inPlaceTarget });
          hints.push(
            `[Edit tool preference: Modified ${path.basename(inPlaceTarget)} via shell in-place edit. Use edit(path, ...) instead of sed -i / perl -pi so automatic syntax and lint checks run.]`,
          );
        }
        if (startedAt !== undefined && (inPlaceTarget || /\bpython3?\b/.test(cmd))) {
          const modifiedFiles = findRecentlyModifiedCodeFiles(ctx.cwd, startedAt);
          for (const relPath of modifiedFiles) {
            if (/\.(?:css|html?|js|mjs|cjs|ts)$/i.test(relPath) && !isVerifyHelperFile(relPath)) {
              try {
                const absTarget = resolveWorkspacePath(relPath, ctx.cwd);
                if (absTarget && fs.existsSync(absTarget)) {
                  lastUiSourceEdit = {
                    file: path.basename(absTarget),
                    mtimeMs: fs.statSync(absTarget).mtimeMs,
                  };
                }
              } catch {
                // Ignore stat failures on transient paths.
              }
              for (const trackedPath of Array.from(fileModifyCounts.keys())) {
                if (isVerifyHelperFile(trackedPath)) {
                  fileModifyCounts.delete(trackedPath);
                }
              }
            }
            if (/\.(?:py|js|mjs|cjs|ts)$/i.test(relPath)) {
              const lintRes = lintFileIssues(relPath, ctx.cwd);
              if (lintRes.syntaxError || lintRes.lintErrors.length > 0) {
                const parts: string[] = [];
                if (lintRes.syntaxError) parts.push(`Syntax error:\n${lintRes.syntaxError}`);
                if (lintRes.lintErrors.length > 0) {
                  parts.push(`Lint issues:\n${lintRes.lintErrors.slice(0, 6).join("\n")}`);
                }
                hints.push(`[ACTION REQUIRED: Bash mutation in ${relPath} has error(s):\n${parts.join("\n")}\nFix these before moving on.]`);
              }
            }
            if (relPath.toLowerCase().endsWith(".py")) {
              try {
                const absPy = resolveWorkspacePath(relPath, ctx.cwd);
                if (absPy) {
                  const st = fs.statSync(absPy);
                  if (st.isFile() && st.size > 0 && st.size <= MAX_PY_PERF_SCAN_BYTES) {
                    const hazards = checkPythonPerfHazards(fs.readFileSync(absPy, "utf-8"));
                    if (shouldEmitPerfHazard(seenPerfHazards, relPath, hazards)) {
                      hints.push(`[ACTION REQUIRED: Static O(K^2) hazard(s) in ${relPath}:\n${hazards.join("\n")}]`);
                    }
                  }
                }
              } catch {
                // Ignore unreadable files.
              }
            }
          }
        }
      }

      const shellCmd = stripHeredocBodies(cmd);
      if (/\bpi-verify-ui\b/.test(shellCmd)) {
        piVerifyUiRan = true;
        for (const tip of detectPiVerifyUiUsageTips(cmd, fullText)) {
          hints.push(tip);
        }
        const visual = extractPiVerifyUiVisualWarnings(fullText);
        for (const w of visual.warnings) {
          appendLocalTrace("local-context-guard", "ui_visual_warning", { warning: w });
          hints.push(w);
        }
        if (visual.screenshotPath) {
          hints.push(
            `[Visual check next: Call read('${visual.screenshotPath}') to visually inspect the rendered PNG for covered controls/pagination, ragged wrapping, clipped text, misleading pointer cursors, or competing buttons, and fix what you see once.]`,
          );
        } else if (!event.isError && visual.missingScreenshot) {
          hints.push(
            "[Visual check tip: Re-run your final real-Chrome pi-verify-ui check with '--screenshot /tmp/ui-check.png' (and '--viewport 390x844 --screenshot /tmp/ui-mobile.png' if responsive) and call read on the PNG to catch visual/occlusion bugs.]",
          );
        }
      } else if (!piVerifyUiRan && /\b(?:agent-browser|browser-use)\b/.test(shellCmd)) {
        hints.push(
          "[Browser efficiency hint: Do not drive agent-browser or browser-use manually. Use pi-verify-ui --dom /ABS/PATH/file.html --eval-js ... for fast virtual DOM checks, or pi-verify-ui /ABS/PATH/file.html --eval-js ... for single-shot headless Chrome verification.]",
        );
      }

      const cliFamily = extractCliCommandFamily(cmd);
      if (cliFamily) {
        const staleBundle = detectStaleHtmlBundle(cmd, ctx.cwd, lastUiSourceEdit);
        if (staleBundle) {
          appendLocalTrace("local-context-guard", "stale_bundle_hint", staleBundle);
          hints.push(
            `[ACTION REQUIRED: Stale bundle warning: ${staleBundle.sourceFile} was modified more recently than ${staleBundle.htmlFile}. Rebuild ${staleBundle.htmlFile} before trusting UI verification results.]`,
          );
        }
        const famCount = (cliFamilyCounts.get(cliFamily) ?? 0) + 1;
        cliFamilyCounts.set(cliFamily, famCount);
        if (famCount >= 6 && (famCount - 6) % 4 === 0) {
          appendLocalTrace("local-context-guard", "cli_loop_hint", {
            family: cliFamily,
            count: famCount,
          });
          if (cliFamily === "pi-verify-ui") {
            hints.push(
              `[CLI batching hint: ${famCount} pi-verify-ui calls in this session. Put all remaining async/sync UI assertions in 1 .js file (supports multi-statement code, trailing ';', and await) passed via --eval-js check.js and run 1 final real-Chrome check without --dom.]`,
            );
          } else if (cliFamily === "agent-browser" || cliFamily === "browser-use") {
            hints.push(
              `[CLI batching hint: ${famCount} ${cliFamily} calls in this session. Stop turn-by-turn browser CLI calls and use pi-verify-ui --dom /ABS/PATH/file.html --eval-js ... (fast virtual DOM) or pi-verify-ui /ABS/PATH/file.html --eval-js ... (single-shot real headless Chrome).]`,
            );
          } else {
            hints.push(
              `[CLI batching hint: ${famCount} ${cliFamily} calls in this session. Batch remaining requests into a single script or compound command instead of calling ${cliFamily} turn-by-turn.]`,
            );
          }
        }
      }

      if (
        cmd.length > 0 &&
        cmd.length < 160 &&
        !/\bpi-verify-ui\b/.test(cmd) &&
        !/\b(?:python3?|node)\s+[a-zA-Z0-9_.-]+\.(?:py|js|mjs)\b/.test(cmd)
      ) {
        consecutiveShortBash += 1;
        if (
          SHORT_BASH_STREAK_NUDGE > 0 &&
          consecutiveShortBash >= SHORT_BASH_STREAK_NUDGE &&
          consecutiveShortBash % SHORT_BASH_STREAK_NUDGE === 0
        ) {
          hints.push(
            `[Bash efficiency hint: ${consecutiveShortBash} consecutive short shell commands. Chain independent read-only checks into 1 command with && or ; and append || true to grep checks expecting 0 matches.]`,
          );
        }
      } else {
        consecutiveShortBash = 0;
      }

      const sessions = extractAgentBrowserSessions(cmd);
      for (const s of sessions.closed) {
        openBrowserSessions.delete(s);
      }
      if (!event.isError) {
        for (const s of sessions.opened) {
          openBrowserSessions.add(s);
        }
      }

      if (/\bagent-browser\s+eval\b/.test(cmd)) {
        consecutiveAgentBrowserEvals += 1;
        if (
          AGENT_BROWSER_EVAL_BATCH_NUDGE > 0 &&
          consecutiveAgentBrowserEvals >= AGENT_BROWSER_EVAL_BATCH_NUDGE &&
          consecutiveAgentBrowserEvals % AGENT_BROWSER_EVAL_BATCH_NUDGE === 0
        ) {
          hints.push(
            `[Browser efficiency hint: ${consecutiveAgentBrowserEvals} consecutive agent-browser eval calls. Switch to a single pi-verify-ui --dom /ABS/PATH/file.html --eval-js ... or pi-verify-ui /ABS/PATH/file.html --eval-js ... call and close any open agent-browser session.]`,
          );
        }
      } else {
        consecutiveAgentBrowserEvals = 0;
      }

      if (!event.isError || /\b(?:pi-verify-ui|agent-browser)\b/.test(cmd)) {
        consecutiveVerifyScriptErrors = 0;
      } else if (VERIFY_SCRIPT_CMD_RE.test(cmd)) {
        consecutiveVerifyScriptErrors += 1;
        if (consecutiveVerifyScriptErrors >= 2) {
          hints.push(
            "[Browser verification nudge: Stop debugging fragile custom DOM/regex stubs. Use pi-verify-ui --dom /ABS/PATH/file.html --eval-js ... for fast Node happy-dom checks, or pi-verify-ui /ABS/PATH/file.html --eval-js ... for single-shot real headless Chrome verification.]",
          );
        }
      }
    }

    if (toolName === "edit" && event.isError) {
      if (/\[E_DUPLICATE_EDIT\]/i.test(fullText)) {
        hints.push(
          "[Duplicate edit hint: This exact edit is already applied on disk. Do not resend it; move directly to your next edit or verification step.]",
        );
      } else if (/Could not find (?:the exact text|edits\[\d+\])|\[E_NO_MATCH\]|\[E_BAD_REF\]|\[E_STALE_ANCHOR\]|requires an "edits" array/i.test(fullText)) {
        const targetPath = String(event.input?.path ?? event.input?.file_path ?? "");
        const editsArr = Array.isArray(event.input?.edits) ? (event.input.edits as Record<string, unknown>[]) : null;
        const firstOldText = String(editsArr?.[0]?.oldText ?? editsArr?.[0]?.old_text ?? event.input?.oldText ?? "");
        const lineHint = findClosestEditLineHint(targetPath, firstOldText, ctx.cwd);
        if (lineHint) {
          hints.push(lineHint);
        }
        if (/requires an "edits" array/i.test(fullText)) {
          hints.push(
            `[Edit schema hint: Pass "edits" as a real JSON array of objects, never a single-quoted string. Example: ${getEditToolExample()}]`,
          );
        } else if (/\[E_BAD_REF\]|\[E_STALE_ANCHOR\]/i.test(fullText)) {
          hints.push(
            "[Anchor hint: Re-read the target line range with read(path, offset, limit) to copy exact LINE#HASH tags, or pass op='replace_text' with oldText/newText inside edits.]",
          );
        }
      }
    }

    if (toolName === "bash" && event.isError && /\b(?:SyntaxError|IndentationError|TabError)\b/.test(fullText)) {
      hints.push(
        "[Syntax recovery hint: Inspect the exact failing line with read(path, offset, limit) and fix it with edit (or rewrite with write if <= 150 lines) before re-running.]",
      );
    }

    let maxChars = 0;
    let maxLines = 0;
    let headKeep = 35;
    let tailKeep = 45;
    const exemptDoc = isExemptInstructionTarget(toolName, event.input);

    if (exemptDoc) {
      maxChars = DEFAULT_MAX_EXEMPT_DOC_CHARS;
      maxLines = 0;
      headKeep = 160;
      tailKeep = 80;
    } else if (isExplicitLineSliceCommand(toolName, event.input)) {
      maxChars = DEFAULT_MAX_SED_CHARS;
      maxLines = DEFAULT_MAX_SED_LINES;
      headKeep = 110;
      tailKeep = 60;
    } else if (GUARDED_SHELL_TOOLS.has(toolName)) {
      maxChars = DEFAULT_MAX_TOOL_CHARS;
      maxLines = DEFAULT_MAX_TOOL_LINES;
      if (event.isError) {
        headKeep = 25;
        tailKeep = 65;
      }
    } else if (toolName === "read") {
      maxChars = DEFAULT_MAX_READ_CHARS;
      maxLines = DEFAULT_MAX_READ_LINES;
      headKeep = 120;
      tailKeep = 40;
    }

    const needsTrim =
      maxChars > 0 &&
      fullText.length > 0 &&
      (fullText.length > maxChars || (maxLines > 0 && lineCount > maxLines));

    if (!needsTrim && hints.length === 0) {
      return;
    }

    let nextText = fullText;
    if (needsTrim) {
      const targetBodyBudget = Math.max(1200, maxChars - 600);
      const trimmed = trimWithHeadAndTail(fullText, headKeep, tailKeep, targetBodyBudget);
      const spillPath = spillLogToDisk(
        ctx.cwd,
        toolName,
        String(event.toolCallId || "call"),
        fullText,
      );
      const whereNote = spillPath
        ? `Full output saved at ${spillPath}. Inspect slices with read(offset/limit) or python.`
        : "Re-run with head/tail/grep or smaller read(offset/limit) range.";
      nextText = `${trimmed.snippet}\n\n[Trimmed for local speed: kept head+tail from ${fullText.length} chars (${trimmed.totalLines} lines). ${whereNote}]`;
    }

    if (hints.length > 0) {
      nextText = nextText ? `${nextText}\n\n${hints.join("\n")}` : hints.join("\n");
    }

    const resultContent: (TextContent | ImageContent)[] = [
      { type: "text", text: nextText },
      ...nonTextBlocks,
    ];

    return {
      content: resultContent,
      ...(!needsTrim && event.structuredContent !== undefined
        ? { structuredContent: event.structuredContent }
        : {}),
    };
  });

  pi.on("agent_end", (_event, ctx) => {
    if (!lastAssistantSnapshot) return;
    if (fs.existsSync(path.join(ctx.cwd, ".pi-handoff.md"))) return;
    const reason = detectPrematureStop({
      ...lastAssistantSnapshot,
      hadToolCallsInSession,
    });
    if (!reason) return;

    if (reason === "thinking_loop_truncated") {
      setLoopRecoverySignal("thinking_loop");
      if (consecutiveThinkingLoopRetries >= 1) {
        appendLocalTrace("local-context-guard", "thinking_loop_stopped", {
          retries: consecutiveThinkingLoopRetries,
        });
        ctx.ui?.notify?.(
          "Stopped auto-retry after repeated thinking loop truncation.",
          "warning",
        );
        return;
      }
      consecutiveThinkingLoopRetries += 1;
      appendLocalTrace("local-context-guard", "premature_stop", {
        reason,
        retry: consecutiveThinkingLoopRetries,
      });
      ctx.ui?.notify?.(
        "Thinking loop hit token cap; steering once with elevated temperature...",
        "warning",
      );
      const graveyard = formatBlockedActionsNote(recentFailedActions);
      const steerMsg = [
        "Your previous reasoning looped until the token cap without producing a tool call or final answer. Stop re-evaluating already-tested hypotheses and do not repeat prior commands. Either run one genuinely new check or concisely report the exact blocker and what input is needed from the user.",
        graveyard,
      ]
        .filter(Boolean)
        .join(" ");
      pi.sendUserMessage(steerMsg, { deliverAs: "followUp" });
      return;
    }

    if (consecutivePrematureRetries >= MAX_PREMATURE_RETRIES) return;

    consecutivePrematureRetries += 1;
    appendLocalTrace("local-context-guard", "premature_stop", { reason, retry: consecutivePrematureRetries });
    ctx.ui?.notify?.(
      `Auto-continuing after premature stop (${reason}, retry ${consecutivePrematureRetries}/${MAX_PREMATURE_RETRIES})...`,
      "info",
    );
    pi.sendUserMessage(
      reason === "length_truncated"
        ? "Your previous response hit the output token limit (stopReason=length) before finishing its tool call, so the truncated call was dropped. Do NOT retry the same oversized single-file write: split large code into smaller modules (<= 250-300 lines each) or write a compact skeleton and patch incrementally with edit."
        : "You stopped mid-task without calling a tool or finishing your response. Continue immediately: execute your next tool call, verify all deliverables, and write your final summary only when everything is complete.",
      { deliverAs: "followUp" },
    );
  });

  pi.on("session_before_compact", (event) => {
    if (
      shouldCancelThresholdCompactionDuringLoop(
        event.reason,
        consecutiveThinkingLoopRetries,
        compactionsSinceProgress,
      )
    ) {
      appendLocalTrace("local-context-guard", "compaction_loop_guard_cancelled", {
        reason: event.reason,
        thinkingLoopRetries: consecutiveThinkingLoopRetries,
        compactionsSinceProgress,
      });
      return { cancel: true };
    }
  });

  pi.on("session_compact", () => {
    compactionsSinceProgress += 1;
  });

  pi.on("session_shutdown", () => {
    for (const sess of openBrowserSessions) {
      try {
        execFileSync("agent-browser", ["close"], {
          env: { ...process.env, AGENT_BROWSER_SESSION: sess },
          timeout: 3000,
          stdio: "ignore",
        });
      } catch {
        // Ignore cleanup errors during shutdown.
      }
    }
    openBrowserSessions.clear();
  });
}
