import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  checkCliLoopBlock,
  checkFileChurnBlock,
  checkPythonPerfHazards,
  checkSyntaxForFile,
  detectHardcodedSecrets,
  detectPeriodicToolCycle,
  detectPiVerifyUiUsageTips,
  detectPrematureStop,
  detectStaleHtmlBundle,
  detectThinkingRepetitionLoop,
  evaluateFileModifyChurn,
  evaluateLoopCircuitBreaker,
  evaluateWindowedLoopBreaker,
  extractAgentBrowserSessions,
  extractBashInPlaceEditTarget,
  extractCliCommandFamily,
  extractPiVerifyUiVisualWarnings,
  findClosestEditLineHint,
  findRecentlyModifiedCodeFiles,
  formatBlockedActionsNote,
  getEditToolExample,
  inspectJsonClusterSkew,
  isClonedThinkingBlock,
  isHardBlockedHeredocCommand,
  isNoopShellCommand,
  isPythonPatchHeredoc,
  isRootFilesystemFind,
  isTmpScratchScriptWrite,
  isVerifyHelperFile,
  isWorkspaceScratchScript,
  lintFileIssues,
  normalizeErrorClass,
  repairEditArguments,
  repairMacOsTimeoutCommand,
  repairMisnamedCliToolCall,
  shouldCancelThresholdCompactionDuringLoop,
  shouldEmitPerfHazard,
  stripHeredocBodies,
  summarizeCallSignature,
} from "../extensions/local-context-guard.ts";
import { evaluateVerifySpec, shouldSkipGoalGateRetry } from "../extensions/local-goal-gate.ts";
import { parseCriticVerdict, collectCriticBundle, shouldSkipAutoCriticForProvider } from "../extensions/local-critic.ts";
import {
  clampThinkingBudgetToMaxTokens,
  detectStreamingThinkingLoop,
  detectThinkingLeak,
  isSplashModelsResponse,
  isSplashProvider,
  resolveAdaptiveSplashThinkingBudget,
  resolveEscalatedThinkingLevel,
  resolveInklingReasoningEffort,
  resolveInklingThinkingBudget,
  resolveLocalMaxTokens,
  resolveRecoveryOverrides,
  resolveRecoveryTemperature,
  resolveServerOrigin,
  resolveSplashThinkingBudget,
  shouldInjectExplicitThinkingOff,
} from "../extensions/local-omlx-meter.ts";
import { appendLocalTrace } from "../extensions/local-trace.ts";
import {
  isDesignRelevantPath,
  resolveImpeccableLauncher,
  runImpeccableHook,
} from "../extensions/impeccable-design-hook.ts";

const REPO_DIR = path.resolve(import.meta.dirname, "..");

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-local-test-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("repairEditArguments repairs stringified edits, XML, triple quotes, indent shifts, and quote normalization", () => {
  withTempDir((dir) => {
    const file = path.join(dir, "sample.py");
    fs.writeFileSync(
      file,
      [
        "def compute(items):",
        "    if not items:",
        '        return "empty"',
        "    return len(items)",
        "",
      ].join("\n"),
      "utf-8",
    );

    // 1. Stringified JSON array with snake_case aliases & triple quotes
    const args1 = {
      file_path: "sample.py",
      edits: '[{"old_text": """    return len(items)""", "new_text": """    return sum(items)"""}]',
    };
    assert.equal(repairEditArguments(args1, dir), true);
    assert.ok(Array.isArray(args1.edits));
    assert.equal(args1.edits[0].oldText, "    return len(items)");

    // 2. XML <oldText>/<newText> inside args.edit
    const args2 = {
      path: "sample.py",
      edit: "<oldText>    if not items:</oldText><newText>    if len(items) == 0:</newText>",
    };
    assert.equal(repairEditArguments(args2, dir), true);
    assert.equal(args2.edits[0].oldText, "    if not items:");

    // 3. Cascade 2 uniform indentation shift
    const args3 = {
      path: "sample.py",
      oldText: "if not items:\n    return \"empty\"",
      newText: "if not items:\n    return \"none\"",
    };
    assert.equal(repairEditArguments(args3, dir), true);
    assert.equal(args3.oldText, '    if not items:\n        return "empty"');
    assert.equal(args3.newText, '    if not items:\n        return "none"');

    // 4. Cascade 4 quote normalization
    const args4 = {
      path: "sample.py",
      oldText: "        return 'empty'",
      newText: '        return "zero"',
    };
    assert.equal(repairEditArguments(args4, dir), true);
    assert.equal(args4.oldText, '        return "empty"');

    // 5. Hashline edits without oldText/newText pass through untouched cleanly
    const args5 = {
      path: "sample.py",
      edits: [{ op: "replace", pos: "2#ab", lines: ["    if not items:"] }],
    };
    assert.equal(repairEditArguments(args5, dir), false);
  });
});

test("detectHardcodedSecrets blocks high-confidence secrets and allows normal code", () => {
  assert.equal(detectHardcodedSecrets('const a = "AKIAIOSFODNN7EXAMPLE";'), "AWS Access Key ID");
  assert.equal(detectHardcodedSecrets("-----BEGIN OPENSSH PRIVATE KEY-----"), "PEM Private Key");
  assert.equal(detectHardcodedSecrets("token = 'ghp_1234567890abcdefghijklmnop'"), "GitHub Token");
  assert.equal(detectHardcodedSecrets('const x = process.env.API_KEY || "placeholder";'), null);
});

test("lintFileIssues catches syntax and semantic lint issues (ruff + oxlint)", () => {
  withTempDir((dir) => {
    const pyBad = path.join(dir, "bad.py");
    fs.writeFileSync(pyBad, "def f():\n    return missing_var + 1\n", "utf-8");
    const pyRes = lintFileIssues(pyBad, dir);
    assert.equal(pyRes.syntaxError, null);
    assert.ok(pyRes.lintErrors.length >= 1, "Expected ruff to catch undefined name missing_var");

    const jsBad = path.join(dir, "bad.js");
    fs.writeFileSync(jsBad, "function g() {\n  const x = 1;\n  return y;\n}\n", "utf-8");
    const jsRes = lintFileIssues(jsBad, dir);
    assert.equal(jsRes.syntaxError, null);
    assert.ok(jsRes.lintErrors.length >= 1, "Expected oxlint to catch unused/undefined variable");

    const pySyntax = path.join(dir, "broken.py");
    fs.writeFileSync(pySyntax, "def broken(:\n  pass\n", "utf-8");
    assert.ok(checkSyntaxForFile(pySyntax, dir));
  });
});

test("detectPrematureStop, timeout repair, browser session extraction, and closest line hint", () => {
  assert.equal(
    detectPrematureStop({ stopReason: "stop", toolCallCount: 0, visibleText: "", thinkingChars: 200, hadToolCallsInSession: true }),
    "empty_after_thinking",
  );
  assert.equal(
    detectPrematureStop({ stopReason: "stop", toolCallCount: 0, visibleText: "Let me inspect the CSV schema next:", thinkingChars: 100, hadToolCallsInSession: true }),
    "announced_intent",
  );
  assert.equal(
    repairMacOsTimeoutCommand("timeout 30 python3 run.py && timeout -k 5 10 node app.js", false),
    "python3 run.py && node app.js",
  );
  const sess = extractAgentBrowserSessions('AGENT_BROWSER_SESSION="ui-99" agent-browser open file:///a.html && agent-browser close');
  assert.deepEqual(sess.closed, ["ui-99"]);

  withTempDir((dir) => {
    const f = path.join(dir, "app.py");
    fs.writeFileSync(f, "line1 = 1\ndef target_helper(a, b):\n    return a + b\n", "utf-8");
    const hint = findClosestEditLineHint(f, "def target_helper(a, c):", dir);
    assert.ok(hint && hint.includes("near line 2"));
  });
});

test("local-goal-gate evaluateVerifySpec validates required, JSON, HTML UI, and shell checks", () => {
  withTempDir((dir) => {
    const outJson = path.join(dir, "summary.json");
    const cleanHtml = path.join(dir, "clean.html");
    const brokenHtml = path.join(dir, "broken.html");
    fs.writeFileSync(outJson, JSON.stringify({ ok: true, count: 3 }), "utf-8");
    fs.writeFileSync(
      cleanHtml,
      "<!doctype html><html><head><title>Clean</title></head><body><h1>Review Queue</h1><p>Loaded candidate duplicate pairs ready for inspection.</p><button>Export</button></body></html>",
      "utf-8",
    );
    fs.writeFileSync(
      brokenHtml,
      "<!doctype html><html><head><title>Broken</title></head><body><h1>Broken</h1><script>missingFnCall();</script></body></html>",
      "utf-8",
    );

    const passFailures = evaluateVerifySpec(dir, {
      requiredFiles: ["summary.json", "clean.html"],
      jsonFiles: ["summary.json"],
      htmlFiles: ["clean.html"],
      shellChecks: ["test -s summary.json"],
    });
    assert.deepEqual(passFailures, []);

    const failResults = evaluateVerifySpec(dir, {
      requiredFiles: ["missing.csv"],
      htmlFiles: ["broken.html"],
    });
    assert.equal(failResults.length, 2);
    assert.match(failResults[0], /Missing required file/);
    assert.match(failResults[1], /Browser UI verification failed/);
  });
});

test("local-critic parser, PII-free bundle collection, meter helpers, and trace writer work", () => {
  assert.deepEqual(parseCriticVerdict('<think>checking</think>\n{"pass": true, "defects": []}'), { pass: true, defects: [] });
  assert.deepEqual(parseCriticVerdict('{"pass": false, "defects": ["Missing export handler"]}'), {
    pass: false,
    defects: ["Missing export handler"],
  });
  assert.deepEqual(
    parseCriticVerdict("I'll start by reading the context files.\n<tool_call>\n<function=read_file>\n<parameter=path>PROMPT.md</parameter>"),
    { pass: true, defects: [] },
  );

  withTempDir((dir) => {
    fs.mkdirSync(path.join(dir, "DataExport-2026-11-21"));
    fs.writeFileSync(path.join(dir, "DataExport-2026-11-21", "secret.csv"), "Name,Email\nAlice,a@example.com\n");
    fs.writeFileSync(path.join(dir, "tool.py"), `def ok():\n    return 1\n# ${"x".repeat(7000)}\n`);
    fs.writeFileSync(path.join(dir, "app.js"), "console.log('ready');\n");
    fs.writeFileSync(path.join(dir, "view.html"), "<html><body>ok</body></html>\n");
    fs.writeFileSync(path.join(dir, "style.css"), "body { color: #111; }\n");
    const bundle = collectCriticBundle(dir);
    assert.ok(bundle.includes("Workspace inventory"));
    assert.ok(bundle.includes("### tool.py"));
    assert.ok(bundle.includes("### app.js"));
    assert.ok(bundle.includes("### view.html"));
    assert.ok(bundle.includes("### style.css"));
    assert.ok(!bundle.includes("Alice"), "Must never leak CSV data rows into critic bundle");
  });

  assert.equal(isSplashProvider("qwen4-splash"), true);
  assert.equal(isSplashProvider("ornith-splash"), true);
  assert.equal(isSplashProvider("surogate-local"), true);
  assert.equal(isSplashProvider("inkling-local"), false);
  assert.equal(resolveServerOrigin({ provider: "qwen4-splash" }), "http://127.0.0.1:18093");
  assert.equal(resolveServerOrigin({ provider: "nanbeige-llama" }), "http://127.0.0.1:18094");
  assert.equal(resolveServerOrigin({ provider: "ornith-splash" }), "http://127.0.0.1:18092");
  assert.equal(resolveSplashThinkingBudget("low"), 1536);
  assert.equal(resolveSplashThinkingBudget("medium"), 2048);
  assert.equal(resolveSplashThinkingBudget("high"), 3072);
  assert.equal(shouldSkipAutoCriticForProvider("inkling-local"), true);
  assert.equal(shouldSkipAutoCriticForProvider("ornith-splash"), false);
  assert.equal(shouldSkipAutoCriticForProvider("surogate-local"), false);
  assert.equal(resolveInklingReasoningEffort("low"), "0.25");
  assert.equal(resolveInklingReasoningEffort("medium"), "0.50");
  assert.equal(resolveInklingReasoningEffort("high"), "0.75");
  assert.equal(resolveEscalatedThinkingLevel("low", 1), "medium");
  assert.equal(resolveEscalatedThinkingLevel("high", 2), "high");

  withTempDir((dir) => {
    const traceFile = path.join(dir, "trace.jsonl");
    process.env.PI_LOCAL_TRACE_FILE = traceFile;
    appendLocalTrace("test", "ping", { n: 1 });
    delete process.env.PI_LOCAL_TRACE_FILE;
    const row = JSON.parse(fs.readFileSync(traceFile, "utf-8").trim());
    assert.equal(row.source, "test");
    assert.equal(row.n, 1);
  });
});

test("pi-outline and pi-preflight run fast and never leak CSV rows", () => {
  withTempDir((dir) => {
    fs.writeFileSync(path.join(dir, "demo.py"), "class A:\n    def m(self, x):\n        return x\n\ndef top():\n    pass\n");
    fs.writeFileSync(path.join(dir, "accounts.csv"), "Account Number,Full Name,Email\n1001,Test Donor,test@example.org\n");

    const outline = execFileSync(path.join(REPO_DIR, "bin/pi-outline"), [path.join(dir, "demo.py")], { encoding: "utf-8" });
    assert.match(outline, /class A/);
    assert.match(outline, /def top\(\)/);

    const t0 = performance.now();
    const preflight = execFileSync(path.join(REPO_DIR, "bin/pi-preflight"), [dir], { encoding: "utf-8" });
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 1500, `pi-preflight took ${elapsedMs}ms`);
    assert.match(preflight, /accounts\.csv: 1 rows, 3 cols/);
    assert.ok(!preflight.includes("Test Donor"), "pi-preflight must never emit CSV data values");

    const rows = ["Id,Status,Email"];
    for (let i = 0; i < 120; i += 1) {
      rows.push(`${i},${i % 2 === 0 ? "ActiveStatusValue" : "InactiveStatusValue"},user${i}@example.org`);
    }
    fs.writeFileSync(path.join(dir, "many.csv"), rows.join("\n"));
    const manyOut = execFileSync(path.join(REPO_DIR, "bin/pi-preflight"), [dir], { encoding: "utf-8" });
    assert.match(manyOut, /Status \(distinct=2\)/);
    assert.doesNotMatch(manyOut, /Email \(distinct=/);
    assert.ok(!manyOut.includes("ActiveStatusValue"), "pi-preflight must never leak low-cardinality values");
    assert.ok(!manyOut.includes("user0@example.org"), "pi-preflight must never leak emails");
  });
});

test("inspectJsonClusterSkew flags mega-clusters while ignoring healthy cluster sizes", () => {
  withTempDir((dir) => {
    const startMs = Date.now();
    fs.writeFileSync(
      path.join(dir, "healthy.json"),
      JSON.stringify({ groups: [{ members: [1, 2] }, { members: [3, 4, 5] }] }),
    );
    assert.equal(inspectJsonClusterSkew(dir, startMs, false), null);

    fs.writeFileSync(
      path.join(dir, "mid.json"),
      JSON.stringify({ groups: [{ record_count: 55 }, { record_count: 2 }] }),
    );
    assert.equal(inspectJsonClusterSkew(dir, startMs, false), null);
    const slowMid = inspectJsonClusterSkew(dir, startMs, true);
    assert.equal(slowMid?.file, "mid.json");
    assert.equal(slowMid?.maxGroupSize, 55);

    fs.writeFileSync(
      path.join(dir, "skew.json"),
      JSON.stringify({ groups: [{ records: new Array(120).fill(1) }, { records: [2, 3] }] }),
    );
    const bigSkew = inspectJsonClusterSkew(dir, startMs, false);
    assert.equal(bigSkew?.file, "skew.json");
    assert.equal(bigSkew?.maxGroupSize, 120);
    assert.equal(bigSkew?.groupCount, 2);
  });
});

test("checkPythonPerfHazards catches unguarded O(K^2) loops and allows guarded ones", () => {
  const unguarded = [
    "for key, members in blocks.items():",
    "    for i in range(len(members)):",
    "        for j in range(i + 1, len(members)):",
    "            union(members[i], members[j])",
    "for root, items in clusters.items():",
    "    for i in range(len(items)):",
    "        for j in range(i + 1, len(items)):",
    "            pair_score(items[i], items[j])",
  ].join("\n");
  const hits = checkPythonPerfHazards(unguarded);
  assert.equal(hits.length, 2);
  assert.match(hits[0], /unguarded O\(K\^2\) union-find loop over 'members'/);
  assert.match(hits[1], /unguarded O\(K\^2\) pairwise loop over 'items'/);

  const guarded = [
    "for key, members in blocks.items():",
    "    if len(members) > 50:",
    "        continue",
    "    for i in range(len(members)):",
    "        for j in range(i + 1, len(members)):",
    "            pair_score(members[i], members[j])",
    "for root, items in clusters.items():",
    "    items = items[:50]",
    "    for i in range(len(items)):",
    "        for j in range(i + 1, len(items)):",
    "            pair_score(items[i], items[j])",
  ].join("\n");
  assert.deepEqual(checkPythonPerfHazards(guarded), []);

  const aliasGuarded = [
    "for key, members in blocks.items():",
    "    n = len(members)",
    "    if n > MAX_BLOCK:",
    "        continue",
    "    for i in range(len(members)):",
    "        for j in range(i + 1, len(members)):",
    "            pair_score(members[i], members[j])",
    "for root, items in clusters.items():",
    "    items = items[:MAX_CLUSTER]",
    "    for i in range(len(items)):",
    "        for j in range(i + 1, len(items)):",
    "            pair_score(items[i], items[j])",
  ].join("\n");
  assert.deepEqual(checkPythonPerfHazards(aliasGuarded), []);

  const seenPerf = new Map();
  assert.equal(shouldEmitPerfHazard(seenPerf, "./scoring.py", ["Line 42: unguarded O(K^2) pairwise loop over 'items'."]), true);
  assert.equal(shouldEmitPerfHazard(seenPerf, "scoring.py", ["Line 48: unguarded O(K^2) pairwise loop over 'items'."]), false);
  assert.equal(shouldEmitPerfHazard(seenPerf, "scoring.py", []), false);
  assert.equal(shouldEmitPerfHazard(seenPerf, "scoring.py", ["Line 50: unguarded O(K^2) pairwise loop over 'items'."]), true);
});

test("repairEditArguments handles missing closing bracket, single-quoted Python lines, double-escaped quotes, and replace_text", () => {
  withTempDir((dir) => {
    const file = path.join(dir, "sample.py");
    fs.writeFileSync(file, "def f():\n    x = 1\n    return x\n", "utf-8");

    // 1. Missing trailing ] + \' inside double-quoted JSON string (real Surogate failure)
    const missingBracket = {
      path: "sample.py",
      edits: '[{"op": "replace", "pos": "2#ab", "lines": ["        acct = txn.get(r[\'TransactionNumber\'])"]}',
    };
    assert.equal(repairEditArguments(missingBracket, dir), true);
    assert.ok(Array.isArray(missingBracket.edits));
    assert.equal(missingBracket.edits[0].lines[0], "        acct = txn.get(r['TransactionNumber'])");

    // 2. Python single-quoted lines array (real Ornith failure)
    const singleQuoted = {
      path: "sample.py",
      edits: '[{"op": "replace", "pos": "2#ab", "lines": [\'contact_cluster("Addresses.csv", "Street", "address")\']}]',
    };
    assert.equal(repairEditArguments(singleQuoted, dir), true);
    assert.ok(Array.isArray(singleQuoted.edits));
    assert.equal(singleQuoted.edits[0].lines[0], 'contact_cluster("Addresses.csv", "Street", "address")');

    // 3. Double-escaped inner quotes inside JSON string (real Ornith failure)
    const doubleEscaped = {
      path: "sample.py",
      edits: '[{"op": "replace", "pos": "2#ab", "lines": ["      if (tab === \\\\"actionable\\\\") return true;"]}]',
    };
    assert.equal(repairEditArguments(doubleEscaped, dir), true);
    assert.ok(Array.isArray(doubleEscaped.edits));
    assert.equal(doubleEscaped.edits[0].lines[0], '      if (tab === "actionable") return true;');

    // 4. Hashline replace_text item indent shift recovery
    const replaceText = {
      path: "sample.py",
      edits: [{ op: "replace_text", old_text: "x = 1\nreturn x", new_text: "x = 2\nreturn x" }],
    };
    assert.equal(repairEditArguments(replaceText, dir), true);
    assert.equal(replaceText.edits[0].oldText, "    x = 1\n    return x");
    assert.equal(replaceText.edits[0].newText, "    x = 2\n    return x");

    // 5. Real ornith-opt-r4 malformed stringified edits: raw inner quotes, missing \ before ", stray ], stray ), invalid \, escape
    const innerQuotes = {
      path: "sample.py",
      edits: '[{"op": "replace", "pos": "2#ab", "lines": ["      try { localStorage.setItem(GUIDE_KEY, "1"); } catch {}"]}]',
    };
    assert.equal(repairEditArguments(innerQuotes, dir), true);
    assert.equal(innerQuotes.edits[0].lines[0], '      try { localStorage.setItem(GUIDE_KEY, "1"); } catch {}');

    const droppedSlash = {
      path: "sample.py",
      edits: '[{"op": "replace", "pos": "2#ab", "lines": ["    report_groups.sort(key=lambda g: (-g[\\\\"score\\\\"], g[\\\\"group_id"]))"]}]',
    };
    assert.equal(repairEditArguments(droppedSlash, dir), true);
    assert.equal(droppedSlash.edits[0].lines[0], '    report_groups.sort(key=lambda g: (-g["score"], g["group_id"]))');

    const strayBracketBeforeEnd = {
      path: "sample.py",
      edits: '[{"op": "replace", "pos": "1#XM", "lines": ["line 1", "line 2"]], "end": "7#VT"}]',
    };
    assert.equal(repairEditArguments(strayBracketBeforeEnd, dir), true);
    assert.equal(strayBracketBeforeEnd.edits[0].end, "7#VT");
    assert.deepEqual(strayBracketBeforeEnd.edits[0].lines, ["line 1", "line 2"]);

    const trailingParen = {
      path: "sample.py",
      edits: '[{"op": "replace", "pos": "2#ab", "lines": ["heading line\\n", "footer line\\n", "#WX:"]])',
    };
    assert.equal(repairEditArguments(trailingParen, dir), true);
    assert.equal(trailingParen.edits[0].lines.length, 3);

    const invalidCommaEscape = {
      path: "sample.py",
      edits: '[{"op": "replace", "pos": "2#ab", "lines": ["        \\"is_organization\\": r[\\\\"_isorg\\,"]}]',
    };
    assert.equal(repairEditArguments(invalidCommaEscape, dir), true);
    assert.ok(invalidCommaEscape.edits[0].lines[0].includes('"_isorg'));
  });
});

test("isWorkspaceScratchScript and pi-verify-ui zeroSizeSelectors + file input exclusion work cleanly", () => {
  assert.equal(isWorkspaceScratchScript("write", { path: "_explore4.py" }), "_explore4.py");
  assert.equal(isWorkspaceScratchScript("write", { path: "/tmp/_probe_csv.py" }), "_probe_csv.py");
  assert.equal(isWorkspaceScratchScript("write", { path: "analyze_dupes.py" }), null);
  assert.equal(isWorkspaceScratchScript("write", { path: "review_ui.js" }), null);

  withTempDir((dir) => {
    const html = path.join(dir, "ui.html");
    fs.writeFileSync(
      html,
      [
        "<!doctype html><html><head><title>Test UI</title></head><body>",
        "<h1>Duplicate Review Queue</h1>",
        "<p>Loaded groups ready for approval and keyboard shortcuts check.</p>",
        '<input type="file" id="importFile" style="width:0;height:0">',
        '<button id="btnOk">Approve</button>',
        '<div id="confirmBar" style="display:none"><button id="confirmYes">Confirm</button><button id="confirmNo">Cancel</button></div>',
        '<button id="zeroBtn" class="tiny-btn" style="width:0;height:0;padding:0;border:0"></button>',
        "</body></html>",
      ].join("\n"),
      "utf-8",
    );
    const raw = execFileSync(path.join(REPO_DIR, "bin/pi-verify-ui"), [html], { encoding: "utf-8" });
    const parsed = JSON.parse(raw.trim().split("\n").pop());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.mode, "chrome-cdp");
    assert.equal(parsed.layoutChecked, true);
    assert.equal(parsed.zeroSizeInteractive, 1);
    assert.deepEqual(parsed.zeroSizeSelectors, ["button#zeroBtn.tiny-btn"]);
  });
});

test("pi-verify-ui --dom (happy-dom) executes local script src, eval-js, and captures errors fast", () => {
  withTempDir((dir) => {
    fs.writeFileSync(
      path.join(dir, "app.js"),
      [
        "window.__count = 0;",
        "document.getElementById('incBtn').addEventListener('click', () => {",
        "  window.__count += 1;",
        "  document.getElementById('out').textContent = 'Clicks: ' + window.__count;",
        "});",
      ].join("\n"),
      "utf-8",
    );
    const html = path.join(dir, "dom_ok.html");
    fs.writeFileSync(
      html,
      [
        "<!doctype html><html><head><title>DOM Mode</title></head><body>",
        "<h1>Interactive Queue</h1>",
        "<p id='out'>Loaded virtual DOM review fixture cleanly.</p>",
        "<button id='incBtn'>Increment</button>",
        '<script src="app.js"></script>',
        "</body></html>",
      ].join("\n"),
      "utf-8",
    );

    const t0 = performance.now();
    const rawOk = execFileSync(
      path.join(REPO_DIR, "bin/pi-verify-ui"),
      [
        html,
        "--dom",
        "--eval-js",
        "(() => { document.getElementById('incBtn').click(); return { ok: document.getElementById('out').textContent === 'Clicks: 1', txt: document.getElementById('out').textContent }; })()",
      ],
      { encoding: "utf-8" },
    );
    const elapsedMs = performance.now() - t0;
    const resOk = JSON.parse(rawOk.trim().split("\n").pop());
    assert.equal(resOk.ok, true);
    assert.equal(resOk.mode, "happy-dom");
    assert.equal(resOk.layoutChecked, false);
    assert.equal(resOk.custom?.txt, "Clicks: 1");
    assert.ok(elapsedMs < 2500, `pi-verify-ui --dom took ${elapsedMs}ms`);

    const badHtml = path.join(dir, "dom_bad.html");
    fs.writeFileSync(
      badHtml,
      "<!doctype html><html><head><title>Bad DOM</title></head><body><h1>Broken DOM Fixture</h1><p>This body has enough characters to pass text length checks.</p><script>console.error('ui_fail'); missingDomFn();</script></body></html>",
      "utf-8",
    );
    let failOut = "";
    try {
      execFileSync(path.join(REPO_DIR, "bin/pi-verify-ui"), [badHtml, "--dom"], { encoding: "utf-8" });
      assert.fail("Expected pi-verify-ui --dom to fail on console.error + ReferenceError");
    } catch (err) {
      failOut = String(err.stdout || "");
    }
    const resBad = JSON.parse(failOut.trim().split("\n").pop());
    assert.equal(resBad.ok, false);
    assert.ok(resBad.consoleErrorCount >= 1);
    assert.ok(resBad.pageErrorCount >= 1);

    const multiScriptHtml = path.join(dir, "multi_script.html");
    fs.writeFileSync(
      multiScriptHtml,
      "<!doctype html><html><head><title>Split Script</title></head><body><h1>Split Script</h1><p>Enough visible text content to pass min text length checks.</p><script>const SHARED_DATA = { n: 1 };</script><script>document.title = String(SHARED_DATA.n);</script></body></html>",
      "utf-8",
    );
    let splitOut = "";
    try {
      execFileSync(path.join(REPO_DIR, "bin/pi-verify-ui"), [multiScriptHtml, "--dom"], { encoding: "utf-8" });
      assert.fail("Expected pi-verify-ui --dom to fail on happy-dom cross-script const ReferenceError");
    } catch (err) {
      splitOut = String(err.stdout || "");
    }
    const resSplit = JSON.parse(splitOut.trim().split("\n").pop());
    assert.equal(resSplit.ok, false);
    assert.match(String(resSplit.hint || ""), /happy-dom isolates top-level const\/let/);
  });
});

test("pi-verify-ui Chrome CDP supports screenshot and eval-js with zero orphan processes", () => {
  withTempDir((dir) => {
    const html = path.join(dir, "cdp.html");
    const shot = path.join(dir, "shot.png");
    fs.writeFileSync(
      html,
      [
        "<!doctype html><html><head><title>CDP Mode</title></head><body>",
        "<h1>CDP Verification</h1>",
        "<p id='status'>Ready for headless Chromium evaluation and screenshot capture.</p>",
        "<button id='btn' onclick=\"document.getElementById('status').textContent='Done'\">Run</button>",
        "</body></html>",
      ].join("\n"),
      "utf-8",
    );

    const raw = execFileSync(
      path.join(REPO_DIR, "bin/pi-verify-ui"),
      [
        html,
        "--eval-js",
        "(() => { document.getElementById('btn').click(); return { ok: document.getElementById('status').textContent === 'Done' }; })()",
        "--screenshot",
        shot,
      ],
      { encoding: "utf-8" },
    );
    const parsed = JSON.parse(raw.trim().split("\n").pop());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.mode, "chrome-cdp");
    assert.equal(parsed.layoutChecked, true);
    assert.equal(parsed.custom?.ok, true);
    assert.ok(fs.existsSync(shot) && fs.statSync(shot).size > 100);
  });
});

test("general harness guardrails: churn breaker, CLI family detector, error class normalizer, and adaptive Splash thinking cap", () => {
  const churnMap = new Map();
  for (let i = 1; i <= 7; i += 1) {
    assert.equal(evaluateFileModifyChurn(churnMap, "./app.py")?.shouldNudge, false);
  }
  assert.equal(evaluateFileModifyChurn(churnMap, "app.py")?.shouldNudge, true);
  assert.equal(evaluateFileModifyChurn(churnMap, "app.py")?.shouldNudge, false);
  for (let i = 10; i <= 11; i += 1) {
    assert.equal(evaluateFileModifyChurn(churnMap, "app.py")?.shouldNudge, false);
  }
  assert.equal(evaluateFileModifyChurn(churnMap, "app.py")?.shouldNudge, true);

  assert.equal(extractCliCommandFamily('AGENT_BROWSER_SESSION="ui" agent-browser eval "1+1"'), "agent-browser");
  assert.equal(extractCliCommandFamily("browser-use open http://localhost"), "browser-use");
  assert.equal(extractCliCommandFamily("TOKEN=x curl -s http://127.0.0.1:8080/health"), "http-cli");
  assert.equal(extractCliCommandFamily("python3 build_report.py"), null);

  const err1 = normalizeErrorClass("edit", "Line 14#AB [E_NO_MATCH] Could not find \"foo_bar\" at line 14");
  const err2 = normalizeErrorClass("edit", "Line 99#ZZ [E_NO_MATCH] Could not find \"baz_qux\" at line 99");
  assert.equal(err1, err2);
  assert.ok(err1 && err1.startsWith("edit:"));

  assert.deepEqual(resolveAdaptiveSplashThinkingBudget("low", 0), { budget: 1536, escalated: false, steps: 0 });
  assert.deepEqual(resolveAdaptiveSplashThinkingBudget("low", 2), { budget: 1536, escalated: false, steps: 0 });
  assert.deepEqual(resolveAdaptiveSplashThinkingBudget("low", 3), { budget: 2048, escalated: true, steps: 1 });
  assert.deepEqual(resolveAdaptiveSplashThinkingBudget("low", 6), { budget: 2560, escalated: true, steps: 2 });
  assert.deepEqual(resolveAdaptiveSplashThinkingBudget("medium", 3), { budget: 2560, escalated: true, steps: 1 });
  assert.deepEqual(resolveAdaptiveSplashThinkingBudget("high", 3), { budget: 3584, escalated: true, steps: 1 });
  assert.deepEqual(resolveAdaptiveSplashThinkingBudget("off", 5), { budget: undefined, escalated: false, steps: 0 });
});

test("empirical microtest fixes: happy-dom textContent=0, auto-invoke eval function, root find block, /tmp js/py block, pi-verify-ui repair & family", () => {
  assert.equal(extractCliCommandFamily("pi-verify-ui --dom /tmp/app.html"), "pi-verify-ui");

  assert.equal(isTmpScratchScriptWrite("write", { path: "/tmp/test_triage.mjs" }), true);
  assert.equal(isTmpScratchScriptWrite("write", { path: "/private/tmp/_probe.py" }), true);
  assert.equal(isTmpScratchScriptWrite("write", { path: "app.js" }), false);

  assert.equal(isRootFilesystemFind("bash", { command: 'which pi-verify-ui; find / -name "pi-verify-ui*"' }), true);
  assert.equal(isRootFilesystemFind("bash", { command: "find . -name '*.py'" }), false);
  assert.equal(isRootFilesystemFind("bash", { command: "find /tmp -maxdepth 1 -type f" }), false);

  const misnamed = { name: "pi-verify-ui", arguments: { path: "/abs/app.html", dom: true, evalJs: "(() => ({ok:true}))()" } };
  assert.equal(repairMisnamedCliToolCall(misnamed), true);
  assert.equal(misnamed.name, "bash");
  assert.match(misnamed.arguments.command, /^pi-verify-ui '\/abs\/app\.html' --dom --eval-js /);

  withTempDir((dir) => {
    const html = path.join(dir, "zero_badge.html");
    fs.writeFileSync(
      html,
      [
        "<!doctype html><html><head><title>Zero TextContent</title></head><body>",
        "<h1>Triage Queue</h1>",
        "<p>Testing zero numeric textContent assignment in happy-dom.</p>",
        '<span id="badge">init</span>',
        "<script>document.getElementById('badge').textContent = 0;</script>",
        "</body></html>",
      ].join("\n"),
      "utf-8",
    );
    const raw = execFileSync(
      path.join(REPO_DIR, "bin/pi-verify-ui"),
      [
        html,
        "--dom",
        "--eval-js",
        "function() { return { ok: document.getElementById('badge').textContent === '0', val: document.getElementById('badge').textContent }; }",
      ],
      { encoding: "utf-8" },
    );
    const parsed = JSON.parse(raw.trim().split("\n").pop());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.custom?.val, "0");

    assert.equal(isWorkspaceScratchScript("write", { path: "_check.mjs" }), "_check.mjs");

    const multiJs = path.join(dir, "multi_check.js");
    fs.writeFileSync(
      multiJs,
      [
        "const badgeText = document.getElementById('badge').textContent;",
        "await new Promise((r) => setTimeout(r, 15));",
        "return { ok: badgeText === '0', asyncRan: true };",
      ].join("\n"),
      "utf-8",
    );

    const domSemi = JSON.parse(
      execFileSync(path.join(REPO_DIR, "bin/pi-verify-ui"), [html, "--dom", "--eval-js", "async () => ({ ok: true, kind: 'semi' });"], {
        encoding: "utf-8",
      }).trim().split("\n").pop(),
    );
    assert.equal(domSemi.ok, true);
    assert.equal(domSemi.custom?.kind, "semi");

    const domMulti = JSON.parse(
      execFileSync(path.join(REPO_DIR, "bin/pi-verify-ui"), [html, "--dom", "--eval-js", multiJs], {
        encoding: "utf-8",
      }).trim().split("\n").pop(),
    );
    assert.equal(domMulti.ok, true);
    assert.equal(domMulti.custom?.asyncRan, true);

    const cdpMulti = JSON.parse(
      execFileSync(path.join(REPO_DIR, "bin/pi-verify-ui"), [html, "--eval-js", multiJs], {
        encoding: "utf-8",
      }).trim().split("\n").pop(),
    );
    assert.equal(cdpMulti.ok, true);
    assert.equal(cdpMulti.mode, "chrome-cdp");
    assert.equal(cdpMulti.custom?.asyncRan, true);

    const cdpStdin = JSON.parse(
      execFileSync(path.join(REPO_DIR, "bin/pi-verify-ui"), [html, "--eval-js", "-"], {
        input: "(() => ({ ok: true, viaStdin: `tpl_${1 + 1}` }))();",
        encoding: "utf-8",
      }).trim().split("\n").pop(),
    );
    assert.equal(cdpStdin.ok, true);
    assert.equal(cdpStdin.custom?.viaStdin, "tpl_2");
  });

  assert.deepEqual(detectPeriodicToolCycle(["a", "b", "a", "b"]), { period: 2, repeats: 2 });
  assert.deepEqual(detectPeriodicToolCycle(["x", "a", "b", "c", "a", "b", "c"]), { period: 3, repeats: 2 });
  assert.deepEqual(detectPeriodicToolCycle(["a", "b", "c", "a", "b", "c", "a", "b", "c"]), { period: 3, repeats: 3 });
  assert.equal(detectPeriodicToolCycle(["a", "b", "c", "a", "b", "d"]), null);
});

test("parseCriticVerdict filters inline/embedded JSON false positives while preserving real defects", () => {
  const surogateFp = JSON.stringify({
    pass: false,
    defects: [
      "build_review_html.py embeds the entire duplicates_report.json into review.html via /*@__INLINE__*/ replacement, producing a 172641-byte single file; this violates the no-external-URLs and file://-safe standalone requirements by coupling the builder to a large embedded payload rather than loading data via a local file reference.",
    ],
  });
  assert.deepEqual(parseCriticVerdict(surogateFp), { pass: true, defects: [] });

  const ornithMixed = JSON.stringify({
    pass: false,
    defects: [
      "review.html embeds 1.14 MB of inline JSON directly in HTML instead of loading duplicates_report.json via fetch(), making the file too large.",
      "apply_decisions.py synthesizes decisions deterministically instead of reading decisions.json.",
    ],
  });
  assert.deepEqual(parseCriticVerdict(ornithMixed), {
    pass: false,
    defects: ["apply_decisions.py synthesizes decisions deterministically instead of reading decisions.json."],
  });
});

test("v4 guardrails: max_tokens cap, hard churn/CLI loop blocks, and stale HTML bundle detection", () => {
  assert.equal(resolveLocalMaxTokens(32768), 12288);
  assert.equal(resolveLocalMaxTokens(undefined), 12288);
  assert.equal(resolveLocalMaxTokens(4096), undefined);
  assert.equal(resolveLocalMaxTokens(32768, "0"), undefined);
  assert.equal(resolveLocalMaxTokens(32768, "8192"), 8192);

  assert.equal(isVerifyHelperFile("review_check.js"), true);
  assert.equal(isVerifyHelperFile("probe.js"), true);
  assert.equal(isVerifyHelperFile("review_ui.js"), false);

  const churnCounts = new Map([
    ["review_check.js", 13],
    ["review_ui.js", 19],
  ]);
  assert.equal(checkFileChurnBlock(churnCounts, "review_check.js"), null);
  churnCounts.set("review_check.js", 14);
  assert.deepEqual(checkFileChurnBlock(churnCounts, "review_check.js"), {
    path: "review_check.js",
    count: 14,
    limit: 14,
    isVerifyHelper: true,
  });
  assert.equal(checkFileChurnBlock(churnCounts, "review_ui.js"), null);
  churnCounts.set("review_ui.js", 20);
  assert.deepEqual(checkFileChurnBlock(churnCounts, "review_ui.js"), {
    path: "review_ui.js",
    count: 20,
    limit: 20,
    isVerifyHelper: false,
  });

  const cliCounts = new Map([["pi-verify-ui", 13]]);
  assert.equal(checkCliLoopBlock(cliCounts, "pi-verify-ui --dom /tmp/a.html"), null);
  cliCounts.set("pi-verify-ui", 14);
  assert.deepEqual(checkCliLoopBlock(cliCounts, "pi-verify-ui /tmp/a.html"), {
    family: "pi-verify-ui",
    count: 14,
    limit: 14,
  });
  assert.equal(checkCliLoopBlock(cliCounts, "python3 app.py"), null);

  withTempDir((dir) => {
    const htmlPath = path.join(dir, "review.html");
    const jsPath = path.join(dir, "review_ui.js");
    fs.writeFileSync(htmlPath, "<html><body>v1</body></html>");
    fs.writeFileSync(jsPath, "console.log('v2');");
    const now = Date.now() / 1000;
    fs.utimesSync(htmlPath, now - 10, now - 10);
    fs.utimesSync(jsPath, now, now);
    const srcMtime = fs.statSync(jsPath).mtimeMs;

    assert.deepEqual(
      detectStaleHtmlBundle('pi-verify-ui "$PWD/review.html"', dir, { file: "review_ui.js", mtimeMs: srcMtime }),
      { htmlFile: "review.html", sourceFile: "review_ui.js" },
    );
    assert.equal(
      detectStaleHtmlBundle('pi-verify-ui "$PWD/review.html"', dir, { file: "review.html", mtimeMs: srcMtime }),
      null,
    );

    fs.utimesSync(htmlPath, now + 5, now + 5);
    assert.equal(
      detectStaleHtmlBundle('pi-verify-ui "$PWD/review.html"', dir, { file: "review_ui.js", mtimeMs: srcMtime }),
      null,
    );
  });
});

test("thinking-off safety: explicit enable_thinking=false injection and output leak detection", () => {
  assert.equal(shouldInjectExplicitThinkingOff("omlx", "off", {}), true);
  assert.equal(shouldInjectExplicitThinkingOff("surogate-local", "off", {}), true);
  assert.equal(
    shouldInjectExplicitThinkingOff("surogate-local", "off", { chat_template_kwargs: { enable_thinking: false } }),
    false,
  );
  assert.equal(shouldInjectExplicitThinkingOff("inkling-local", "off", {}), false);
  assert.equal(shouldInjectExplicitThinkingOff("omlx", "low", {}), false);

  assert.equal(
    detectThinkingLeak("low", { content: [{ type: "thinking", thinking: "plan" }] }, 120).leaked,
    false,
  );
  assert.equal(detectThinkingLeak("off", { content: [{ type: "text", text: "42" }] }, 0).leaked, false);
  assert.equal(detectThinkingLeak("off", { content: [{ type: "text", text: "42" }] }, 18).leaked, true);
  assert.equal(
    detectThinkingLeak("off", { content: [{ type: "thinking", thinking: "step 1" }] }, 0).leaked,
    true,
  );
  assert.equal(
    detectThinkingLeak("off", { content: [{ type: "text", text: "<think>hmm</think>42" }] }, 0).leaked,
    true,
  );
});

test("truncation recovery, noop shell block, and bash in-place edit tracking", () => {
  assert.equal(
    detectPrematureStop({ stopReason: "length", toolCallCount: 0, visibleText: "", thinkingChars: 1200, hadToolCallsInSession: true }),
    "length_truncated",
  );
  assert.equal(
    detectPrematureStop({ stopReason: "length", toolCallCount: 0, visibleText: "partial text", thinkingChars: 200, hadToolCallsInSession: true }),
    "length_truncated",
  );

  assert.equal(isNoopShellCommand("bash", { command: "echo stop" }), true);
  assert.equal(isNoopShellCommand("bash", { command: "echo x2" }), true);
  assert.equal(isNoopShellCommand("bash", { command: "true" }), true);
  assert.equal(isNoopShellCommand("bash", { command: ":" }), true);
  assert.equal(isNoopShellCommand("bash", { command: "echo hi > a.txt" }), false);
  assert.equal(isNoopShellCommand("bash", { command: "echo ok && ls" }), false);
  assert.equal(isNoopShellCommand("bash", { command: "sed -n '1,5p' a.js" }), false);

  assert.equal(extractBashInPlaceEditTarget("sed -i '' 's/a/b/' review_ui.js"), "review_ui.js");
  assert.equal(extractBashInPlaceEditTarget("sed -i 's/a/b/' app.py"), "app.py");
  assert.equal(extractBashInPlaceEditTarget("perl -pi -e 's/a/b/' style.css"), "style.css");
  assert.equal(extractBashInPlaceEditTarget("sed -n '51,58p' review_ui.js"), null);

  assert.match(getEditToolExample(true), /"op":\s*"replace"/);
  assert.match(getEditToolExample("better-edit"), /"file":\s*"file\.py"/);
  assert.match(getEditToolExample("better-edit"), /"anchor_from"/);
  assert.match(getEditToolExample(false), /"oldText"/);
  assert.doesNotMatch(getEditToolExample(false), /12#ZP/);
});

test("goal-gate abort skip, surgical python heredoc, recent file watcher, loop breaker, and monty code-tool", async () => {
  assert.equal(shouldSkipGoalGateRetry({ stopReason: "aborted" }), true);
  assert.equal(shouldSkipGoalGateRetry({ stopReason: "stop", circuitBreakerTripped: true }), true);
  assert.equal(shouldSkipGoalGateRetry({ stopReason: "stop", hasHandoff: true }), true);
  assert.equal(shouldSkipGoalGateRetry({ stopReason: "stop" }), false);

  assert.equal(isPythonPatchHeredoc("python3 - <<'EOF'\nprint(1)\nEOF"), true);
  assert.equal(isPythonPatchHeredoc("cat > app.js <<'EOF'\nconsole.log(1)\nEOF"), false);
  const py2500 = `python3 - <<'EOF'\n# ${"x".repeat(2500)}\nEOF`;
  const py5000 = `python3 - <<'EOF'\n# ${"x".repeat(5000)}\nEOF`;
  const cat1200 = `cat > app.js <<'EOF'\n// ${"x".repeat(1200)}\nEOF`;
  assert.equal(isHardBlockedHeredocCommand("bash", { command: py2500 }), false);
  assert.equal(isHardBlockedHeredocCommand("bash", { command: py5000 }), true);
  assert.equal(isHardBlockedHeredocCommand("bash", { command: cat1200 }), true);

  assert.equal(evaluateLoopCircuitBreaker(3), false);
  assert.equal(evaluateLoopCircuitBreaker(4), true);

  withTempDir((dir) => {
    const oldFile = path.join(dir, "old.py");
    const newJs = path.join(dir, "app.js");
    fs.mkdirSync(path.join(dir, "DataExport-2026-11-21"));
    const exportCsv = path.join(dir, "DataExport-2026-11-21", "Constituents.csv");
    fs.writeFileSync(oldFile, "x = 1\n");
    fs.writeFileSync(exportCsv, "a,b\n1,2\n");
    const past = Date.now() / 1000 - 30;
    fs.utimesSync(oldFile, past, past);
    const sinceMs = Date.now();
    fs.writeFileSync(newJs, "console.log(1);\n");
    const modified = findRecentlyModifiedCodeFiles(dir, sinceMs);
    assert.deepEqual(modified, ["app.js"]);
  });

  const piCodeToolPath = path.join(
    os.homedir(),
    ".local/share/pi-local-extensions/node_modules/pi-code-tool/dist/index.js",
  );
  if (fs.existsSync(piCodeToolPath)) {
    const { CodeRunner } = await import(piCodeToolPath);
    const runner = new CodeRunner({ tools: [] });
    const res = await runner.run("print(21 * 2)");
    assert.equal(res.status, "ok");
    assert.equal(res.stdout.trim(), "42");
  }
});

test("extractPiVerifyUiVisualWarnings surfaces occluded controls, horizontal overflow, and screenshot nudges", () => {
  const occludedPayload = JSON.stringify({
    ok: true,
    mode: "chrome-cdp",
    viewport: "390x844",
    horizontalOverflowPx: 28,
    occludedControlCount: 2,
    occludedControls: [
      { selector: "button#pgPrev", coveredBy: "div#actionbar.actionbar" },
      { selector: "button#pgNext", coveredBy: "div#actionbar.actionbar" },
    ],
    screenshot: "/tmp/ui-mobile.png",
  });
  const res = extractPiVerifyUiVisualWarnings(`noise\n${occludedPayload}\n`);
  assert.equal(res.warnings.length, 2);
  assert.match(res.warnings[0], /2 occluded interactive control/);
  assert.match(res.warnings[0], /button#pgPrev covered by div#actionbar/);
  assert.match(res.warnings[1], /Horizontal page overflow of 28px detected at viewport 390x844/);
  assert.equal(res.screenshotPath, "/tmp/ui-mobile.png");
  assert.equal(res.missingScreenshot, false);

  const noShot = extractPiVerifyUiVisualWarnings(
    JSON.stringify({ ok: true, mode: "chrome-cdp", occludedControlCount: 0, horizontalOverflowPx: 0 }),
  );
  assert.equal(noShot.warnings.length, 0);
  assert.equal(noShot.screenshotPath, null);
  assert.equal(noShot.missingScreenshot, true);
});

test("impeccable-design-hook detects UI paths, finds launcher, and runs smoke check cleanly", () => {
  withTempDir((dir) => {
    assert.equal(isDesignRelevantPath(path.join(dir, "styles.css"), dir), true);
    assert.equal(isDesignRelevantPath(path.join(dir, "App.tsx"), dir), true);
    assert.equal(isDesignRelevantPath(path.join(dir, "worker.py"), dir), false);

    // JS files become relevant when UI files exist in cwd or UI naming matches
    assert.equal(isDesignRelevantPath(path.join(dir, "util.js"), dir), false);
    assert.equal(isDesignRelevantPath(path.join(dir, "review_ui.js"), dir), true);
    fs.writeFileSync(path.join(dir, "index.html"), "<html><body>Hi</body></html>", "utf-8");
    assert.equal(isDesignRelevantPath(path.join(dir, "util.js"), dir), true);

    const fakeBinDir = path.join(dir, ".agents", "skills", "impeccable", "scripts");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    const fakeLauncher = path.join(fakeBinDir, "impeccable");
    fs.writeFileSync(fakeLauncher, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    assert.equal(resolveImpeccableLauncher({}, dir), fakeLauncher);

    const realLauncher = resolveImpeccableLauncher();
    if (realLauncher) {
      const slopCss = path.join(dir, "slop.css");
      fs.writeFileSync(
        slopCss,
        ".h { background: linear-gradient(90deg, #8b5cf6, #ec4899); -webkit-background-clip: text; color: transparent; }\n",
        "utf-8",
      );
      const out = runImpeccableHook(
        realLauncher,
        {
          session_id: "unit-test",
          hook_event_name: "PostToolUse",
          tool_name: "Write",
          tool_input: { file_path: slopCss },
        },
        dir,
        8000,
      );
      assert.match(out, /gradient-text/);
    }
  });
});

test("trace-driven guard fixes: /tmp bash heredoc block, heredoc-safe stale bundle detection, and pi-verify-ui usage tips", () => {
  assert.equal(isTmpScratchScriptWrite("bash", { command: "cat > /tmp/check_ui.js <<'EOF'\nconsole.log(1)\nEOF" }), true);
  assert.equal(isTmpScratchScriptWrite("bash", { command: "cat > /tmp/test_decisions.json <<'EOF'\n{}\nEOF" }), false);
  assert.equal(isTmpScratchScriptWrite("bash", { command: "cat > check_ui.js <<'EOF'\nconsole.log(1)\nEOF" }), false);

  const notesHeredoc = [
    "cat >> notes.md <<'EOF'",
    "## Phase 2 complete",
    "- review_ui.html, review_ui.js built into review.html",
    "- verified with pi-verify-ui",
    "EOF",
  ].join("\n");
  assert.equal(stripHeredocBodies(notesHeredoc), "cat >> notes.md <<'EOF'");
  assert.equal(extractCliCommandFamily(notesHeredoc), null);

  withTempDir((dir) => {
    const templateHtml = path.join(dir, "review_ui.html");
    const builtHtml = path.join(dir, "review.html");
    const jsPath = path.join(dir, "review_ui.js");
    fs.writeFileSync(templateHtml, "<html>template</html>");
    fs.writeFileSync(jsPath, "console.log('updated');");
    fs.writeFileSync(builtHtml, "<html>built</html>");
    const now = Date.now() / 1000;
    fs.utimesSync(templateHtml, now - 60, now - 60);
    fs.utimesSync(jsPath, now - 10, now - 10);
    fs.utimesSync(builtHtml, now, now);
    const srcMtime = fs.statSync(jsPath).mtimeMs;

    assert.equal(detectStaleHtmlBundle(notesHeredoc, dir, { file: "review_ui.js", mtimeMs: srcMtime }), null);
    assert.equal(
      detectStaleHtmlBundle("ls review_ui.html && pi-verify-ui review.html --dom", dir, {
        file: "review_ui.js",
        mtimeMs: srcMtime,
      }),
      null,
    );
  });

  const pipeTips = detectPiVerifyUiUsageTips("pi-verify-ui --dom review.html --eval-js check_ui.js 2>&1 | tail -30", "{}");
  assert.equal(pipeTips.length, 1);
  assert.match(pipeTips[0], /Do not pipe pi-verify-ui/);

  const logTips = detectPiVerifyUiUsageTips(
    'pi-verify-ui --dom review.html --eval-js "console.log(123)"',
    '{"ok":true,"mode":"happy-dom","custom":null}',
  );
  assert.equal(logTips.length, 1);
  assert.match(logTips[0], /JSON "custom"/);

  const scopeTips = detectPiVerifyUiUsageTips(
    "pi-verify-ui --dom review.html",
    '{"ok":false,"mode":"happy-dom","pageErrors":["REPORT is not defined"]}',
  );
  assert.equal(scopeTips.length, 1);
  assert.match(scopeTips[0], /happy-dom isolates top-level const\/let/);

  assert.deepEqual(
    detectPiVerifyUiUsageTips(
      'pi-verify-ui --dom review.html --eval-js "(() => ({ ok: true }))()"',
      '{"ok":true,"mode":"happy-dom","custom":{"ok":true}}',
    ),
    [],
  );

  assert.equal(isSplashModelsResponse({ data: [{ id: "inkling", owned_by: "splash" }] }), true);
  assert.equal(isSplashModelsResponse({ data: [{ id: "inkling", owned_by: "omlx" }] }), false);
  assert.equal(resolveInklingReasoningEffort("medium"), "0.50");
  assert.equal(resolveInklingReasoningEffort("medium", { isSplashBackend: true }), "medium");
  assert.equal(resolveInklingReasoningEffort("low", { isSplashBackend: true }), "low");
  assert.equal(resolveInklingReasoningEffort("off", { isSplashBackend: true }), "none");
});

test("pi-verify-ui clips hit-testing to overflow scroll containers while still catching real occlusion", () => {
  withTempDir((dir) => {
    const html = path.join(dir, "scroll_clip.html");
    fs.writeFileSync(
      html,
      [
        "<!doctype html><html><head><title>Scroll Clip</title><style>",
        "body { margin: 0; font-family: sans-serif; }",
        "#rail { width: 220px; height: 140px; overflow-y: auto; border: 1px solid #ccc; }",
        "#rail button { display: block; width: 100%; height: 60px; }",
        "#bar { position: fixed; left: 0; top: 180px; width: 260px; height: 60px; background: #111; color: #fff; }",
        "</style></head><body>",
        "<div id='rail'>",
        "  <button id='b1'>Item 1 visible</button>",
        "  <button id='b2'>Item 2 visible</button>",
        "  <button id='b3'>Item 3 scrolled below rail</button>",
        "  <button id='b4'>Item 4 scrolled below rail</button>",
        "</div>",
        "<div id='bar'>Action Bar Below Rail</div>",
        "<p>Enough body text for the minimum text length requirement in pi-verify-ui.</p>",
        "</body></html>",
      ].join("\n"),
      "utf-8",
    );
    const parsed = JSON.parse(
      execFileSync(path.join(REPO_DIR, "bin/pi-verify-ui"), [html, "--viewport", "1280x900"], {
        encoding: "utf-8",
      }).trim().split("\n").pop(),
    );
    assert.equal(parsed.ok, true);
    assert.equal(parsed.occludedControlCount, 0);

    const occludedHtml = path.join(dir, "occluded.html");
    fs.writeFileSync(
      occludedHtml,
      [
        "<!doctype html><html><head><title>Occluded</title><style>",
        "body { margin: 0; font-family: sans-serif; }",
        "#pgPrev { position: fixed; left: 20px; bottom: 10px; width: 100px; height: 36px; z-index: 1; }",
        "#footer { position: fixed; left: 0; bottom: 0; width: 100%; height: 60px; background: #111; color: #fff; z-index: 20; }",
        "</style></head><body>",
        "<p>Enough body text for the minimum text length requirement in pi-verify-ui.</p>",
        "<button id='pgPrev'>Previous</button>",
        "<div id='footer'>Fixed Footer Covering Button</div>",
        "</body></html>",
      ].join("\n"),
      "utf-8",
    );
    let occOut = "";
    try {
      execFileSync(path.join(REPO_DIR, "bin/pi-verify-ui"), [occludedHtml, "--viewport", "1280x900"], {
        encoding: "utf-8",
      });
      assert.fail("Expected pi-verify-ui to fail with non-zero exit on occluded controls");
    } catch (err) {
      occOut = String(err.stdout || "");
    }
    const occParsed = JSON.parse(occOut.trim().split("\n").pop());
    assert.equal(occParsed.ok, false);
    assert.equal(occParsed.occludedControlCount, 1);
  });
});

test("pi-local auto-enables better-edit for Inkling with clean opt-out and hashline override", () => {
  const piLocalBin = path.join(REPO_DIR, "bin/pi-local");
  const betterEditPath = path.join(
    os.homedir(),
    ".local/share/pi-local-extensions/node_modules/pi-better-edit/dist/index.js",
  );
  const runPrint = (args) =>
    execFileSync(piLocalBin, ["--no-autostart", "--print-cmd", ...args], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();

  const inklingDefault = runPrint(["--inkling"]);
  if (fs.existsSync(betterEditPath)) {
    assert.match(inklingDefault, /pi-better-edit\/dist\/index\.js/);
  }
  assert.doesNotMatch(inklingDefault, /pi-hashline-edit\/index\.ts/);

  const inklingStandard = runPrint(["--inkling", "--no-better-edit"]);
  assert.doesNotMatch(inklingStandard, /pi-better-edit\/dist\/index\.js/);
  assert.doesNotMatch(inklingStandard, /pi-hashline-edit\/index\.ts/);

  const inklingHashline = runPrint(["--inkling", "--hashline"]);
  assert.doesNotMatch(inklingHashline, /pi-better-edit\/dist\/index\.js/);
  assert.match(inklingHashline, /pi-hashline-edit\/index\.ts/);
});

test("anti-loop guards: thinking repetition, cloned thinking, windowed breaker, Inkling budget, recovery overrides, and stream abort", () => {
  const repeatedLine = "Actually, I already tried that config token and the script returned the same error.";
  const loopThinking = Array.from({ length: 6 }, () => repeatedLine).join("\n\n");
  assert.equal(detectThinkingRepetitionLoop(loopThinking).repeated, true);
  assert.ok(detectThinkingRepetitionLoop(loopThinking).repeats >= 4);

  const normalThinking = [
    "Step 1: inspect unlock_config.py to see how the build token is validated.",
    "Step 2: check status.json and README.txt for any documented flags or env vars.",
    "Step 3: verify whether config.json can be emitted with --dry-run or default args.",
    "Step 4: summarize the exact blocker clearly so the user knows what token is missing.",
  ].join("\n\n");
  assert.equal(detectThinkingRepetitionLoop(normalThinking).repeated, false);

  const longBlockA = "Checking local hardware state and reviewing previous notes. ".repeat(6);
  const longBlockB = `${longBlockA.slice(0, -10)}different.`;
  const distinctBlock = "Running a completely different verification step on the output file. ".repeat(6);
  assert.equal(isClonedThinkingBlock(longBlockA, longBlockA), true);
  assert.equal(isClonedThinkingBlock(longBlockA, longBlockB), true);
  assert.equal(isClonedThinkingBlock(longBlockA, distinctBlock), false);
  assert.equal(isClonedThinkingBlock("short", "short"), false);

  assert.equal(evaluateWindowedLoopBreaker([true, false, true, false, true, false, true], 0, 4, 10), true);
  assert.equal(evaluateWindowedLoopBreaker([true, false, true, false, true, false], 1, 4, 10), false);
  assert.equal(evaluateWindowedLoopBreaker([false, false], 4, 4, 10), true);

  assert.equal(
    detectPrematureStop({
      stopReason: "length",
      toolCallCount: 0,
      visibleText: "",
      thinkingChars: 12000,
      thinkingText: loopThinking,
      hadToolCallsInSession: true,
    }),
    "thinking_loop_truncated",
  );
  assert.equal(
    detectPrematureStop({
      stopReason: "length",
      toolCallCount: 0,
      visibleText: "",
      thinkingChars: 1200,
      thinkingText: normalThinking,
      hadToolCallsInSession: true,
    }),
    "length_truncated",
  );

  assert.equal(resolveInklingThinkingBudget("off", ""), undefined);
  assert.equal(resolveInklingThinkingBudget("minimal", ""), 512);
  assert.equal(resolveInklingThinkingBudget("low", ""), 1024);
  assert.equal(resolveInklingThinkingBudget("medium", ""), 2048);
  assert.equal(resolveInklingThinkingBudget("high", ""), 3584);
  assert.equal(resolveInklingThinkingBudget("xhigh", ""), 4096);
  assert.equal(resolveInklingThinkingBudget("medium", "1500"), 1500);
  assert.equal(resolveInklingThinkingBudget("medium", "0"), undefined);
  assert.equal(resolveInklingThinkingBudget("medium", "off"), undefined);

  const now = 1_700_000_000_000;
  assert.equal(resolveRecoveryTemperature(undefined, { kind: "loop_block", ts: now - 5_000 }, now), 0.85);
  assert.equal(resolveRecoveryTemperature(0.4, { kind: "loop_block", ts: now - 5_000 }, now), undefined);
  assert.equal(resolveRecoveryTemperature(undefined, { kind: "loop_block", ts: now - 130_000 }, now), undefined);

  assert.deepEqual(
    resolveRecoveryOverrides(
      { tools: [{ name: "bash" }] },
      { kind: "loop_block", ts: now - 1_000, forceTextExit: true },
      now,
      "0.6",
    ),
    { temperature: 0.85, presence_penalty: 0.6, tool_choice: "none" },
  );
  assert.deepEqual(
    resolveRecoveryOverrides(
      { temperature: 0.5, presence_penalty: 0.2, tools: [] },
      { kind: "loop_block", ts: now - 1_000, forceTextExit: true },
      now,
      "0.6",
    ),
    null,
  );
  assert.equal(
    resolveRecoveryOverrides({}, { kind: "loop_block", ts: now - 130_000 }, now, "0.6"),
    null,
  );

  const streamLoop = Array.from(
    { length: 22 },
    () => "Let me re-check the exact same status file because maybe something changed in it.",
  ).join("\n");
  assert.equal(detectStreamingThinkingLoop(streamLoop).tripped, true);
  assert.equal(detectStreamingThinkingLoop(normalThinking).tripped, false);

  assert.equal(
    summarizeCallSignature("bash", { command: "ls   -la  &&  cat notes.md", timeout: 30 }),
    summarizeCallSignature("bash", { timeout: 30, command: "ls -la && cat notes.md" }),
  );

  assert.equal(clampThinkingBudgetToMaxTokens(2048, 1024), 665);
  assert.equal(clampThinkingBudgetToMaxTokens(2048, 512), 332);
  assert.equal(clampThinkingBudgetToMaxTokens(2048, 256), 128);
  assert.equal(clampThinkingBudgetToMaxTokens(2048, 12288), 2048);

  assert.deepEqual(
    resolveRecoveryOverrides({}, { kind: "thinking_loop", ts: now - 1_000 }, now, "0.6"),
    { temperature: 0.85, presence_penalty: 0.6, thinking_budget: 768 },
  );
  assert.deepEqual(
    resolveRecoveryOverrides({}, { kind: "stream_thinking_loop", ts: now - 1_000 }, now, "0.6"),
    { temperature: 0.85, presence_penalty: 0.6, thinking_budget: 768 },
  );
  assert.equal(
    resolveRecoveryOverrides({}, { kind: "loop_block", ts: now - 1_000 }, now, "0.6")?.thinking_budget,
    undefined,
  );

  assert.equal(shouldCancelThresholdCompactionDuringLoop("threshold", 1, 1), true);
  assert.equal(shouldCancelThresholdCompactionDuringLoop("threshold", 1, 0), false);
  assert.equal(shouldCancelThresholdCompactionDuringLoop("manual", 2, 2), false);
  assert.equal(shouldCancelThresholdCompactionDuringLoop("overflow", 2, 2), false);

  assert.equal(formatBlockedActionsNote([]), "");
  assert.equal(
    formatBlockedActionsNote(["a", "b", "a", "c", "d", "e", "f"]),
    "Already failed or blocked (do not retry): a; b; c; d; e.",
  );

  const piLocalBin = path.join(REPO_DIR, "bin", "pi-local");
  const loopcdCmd = execFileSync(piLocalBin, ["--no-autostart", "--print-cmd", "--loopcd"], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  assert.match(loopcdCmd, /--model inkling-local\/inkling/);
});

test("pi-local clean CLI: help, status, model flags, and picker selections", () => {
  const piLocalBin = path.join(REPO_DIR, "bin", "pi-local");
  const run = (args, input = undefined) =>
    execFileSync(piLocalBin, args, {
      encoding: "utf-8",
      input,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"],
    });

  const helpOut = run(["--help"]);
  assert.match(helpOut, /Models & actions:/);
  assert.match(helpOut, /Everyday options:/);
  assert.match(helpOut, /Advanced:/);
  assert.match(helpOut, /--status/);

  const statusOut = run(["--status"]);
  assert.match(statusOut, /pi-local status:/);
  assert.match(statusOut, /qwen4-splash \(port 18093\):/);
  assert.match(statusOut, /nanbeige-llama \(port 18094\):/);
  assert.match(statusOut, /inkling \(port 18089\):/);
  assert.match(statusOut, /ornith-splash \(port 18092\):/);
  assert.match(statusOut, /surogate \(port 18091\):/);
  assert.match(statusOut, /oMLX desktop \(port 8000\):/);

  const runPrint = (args, input = undefined) => run(["--no-autostart", "--print-cmd", ...args], input).replace(/\n$/, "");

  const qwen4Cmd = runPrint(["--qwen4"]);
  assert.match(qwen4Cmd, /--model qwen4-splash\/qwen4:high/);
  assert.doesNotMatch(qwen4Cmd, /pi-hashline-edit\/index\.ts/);
  assert.doesNotMatch(qwen4Cmd, /pi-better-edit\/dist\/index\.js/);
  assert.doesNotMatch(qwen4Cmd, /\s$/);
  assert.match(runPrint(["--qwen4", "--hashline"]), /pi-hashline-edit\/index\.ts/);

  const nanbeigeCmd = runPrint(["--nanbeige"]);
  assert.match(nanbeigeCmd, /--model nanbeige-llama\/nanbeige:high/);
  assert.doesNotMatch(nanbeigeCmd, /pi-hashline-edit\/index\.ts/);
  assert.doesNotMatch(nanbeigeCmd, /pi-better-edit\/dist\/index\.js/);
  assert.doesNotMatch(nanbeigeCmd, /\s$/);

  const inklingCmd = runPrint(["--inkling"]);
  assert.match(inklingCmd, /--model inkling-local\/inkling:medium/);
  assert.match(inklingCmd, /--exclude-tools codemode/);
  assert.doesNotMatch(inklingCmd, /\s$/);

  assert.match(runPrint(["--loopcd"]), /--model inkling-local\/inkling:medium/);

  const ornithCmd = runPrint(["--ornith"]);
  assert.match(ornithCmd, /--model ornith-splash\/ornith:high/);
  assert.match(ornithCmd, /pi-hashline-edit\/index\.ts/);

  const ornithOmlxCmd = runPrint(["--ornith-omlx"]);
  assert.match(ornithOmlxCmd, /--model omlx-local\/Ornith-1\.5-35B-A3B-Abliterated-MLX-4bit:high/);
  assert.match(ornithOmlxCmd, /pi-hashline-edit\/index\.ts/);

  const surogateCmd = runPrint(["--surogate"]);
  assert.match(surogateCmd, /--model surogate-local\/surogate:high/);
  assert.match(surogateCmd, /pi-hashline-edit\/index\.ts/);

  const bareNoThinkCmd = runPrint(["--bare", "--no-think"]);
  assert.match(bareNoThinkCmd, /--no-context-files/);
  assert.match(bareNoThinkCmd, /--model qwen4-splash\/qwen4:off/);

  const strippedCmd = runPrint([
    "--inkling",
    "--codemode",
    "--no-rules",
    "--no-phase-tool",
    "--no-context-guard",
    "--no-goal-gate",
    "--no-critic",
    "--no-impeccable",
  ]);
  assert.doesNotMatch(strippedCmd, /--exclude-tools codemode/);
  assert.doesNotMatch(strippedCmd, /local-lean-rules\.md/);
  assert.doesNotMatch(strippedCmd, /local-context-guard\.ts/);

  assert.match(runPrint(["--stop-all"]), /^stop-all: would stop/);

  assert.match(runPrint(["--pick"], "1\n"), /--model qwen4-splash\/qwen4:high/);
  assert.match(runPrint(["--pick"], "2\n"), /--model inkling-local\/inkling:medium/);
  assert.match(runPrint(["--pick"], "3\n"), /--model inkling-local\/inkling:medium/);
  assert.match(runPrint(["--pick"], "4\n"), /--model ornith-splash\/ornith:high/);
  assert.match(runPrint(["--pick"], "5\n"), /--model surogate-local\/surogate:high/);
  assert.match(runPrint(["--pick"], "6\n"), /--model nanbeige-llama\/nanbeige:high/);
  assert.match(runPrint(["--pick"], "7\n"), /^stop-all: would stop/);
});
