import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildFeedbackUrl, renderCertificateHtml } from "../out/certificateHtml.js";
import {
  evaluateDiff,
  MCP_PROTOCOL_VERSION,
  MCP_TOOL_VERIFY_DIFF,
  MCP_TOOL_VERIFY_RECEIPT,
  MergeLockClientError,
  normalizeApiKey,
  validateSettings,
  verifyReceiptRemote,
} from "../out/client.js";
import {
  capDiffBuffer,
  captureBranchDiff,
  captureWorkingTreeDiff,
  GitDiffError,
  isAutoCheckEligiblePath,
  MAX_DIFF_BYTES,
  parseRepoSlugFromRemote,
  validateBaseRef,
} from "../out/gitDiff.js";
import { readZipEntriesInMemory } from "../scripts/zip-utils.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const vsixPath = path.join(rootDir, "mergelock-vscode-1.0.0.vsix");
const optionalIpListPath = process.env.MERGELOCK_IP_LIST_PATH ?? null;

const EM_DASH = String.fromCharCode(0x2014);
const EN_DASH = String.fromCharCode(0x2013);

async function waitForCondition(predicate, timeoutMs = 5000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  assert.ok(predicate(), `Condition not met within ${timeoutMs}ms`);
}

function initGitRepo(dir, remote) {
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "MergeLock Test"], { cwd: dir });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: dir });
  if (remote) execFileSync("git", ["remote", "add", "origin", remote], { cwd: dir });
}

function createBaseVscodeMock({ workspace, windowOverrides = {}, registeredCommands, diagnosticEntries, appName = "VS Code", onStatusBarCreated, onPanelCreated }) {
  return {
    Uri: {
      file: (fsPath) => ({ scheme: "file", fsPath, toString: () => `file://${fsPath}` }),
      parse: (val) => ({ scheme: "https", fsPath: val, toString: () => val }),
    },
    Position: class Position { constructor(line, character) { this.line = line; this.character = character; } },
    Range: class Range { constructor(start, end) { this.start = start; this.end = end; } },
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    Diagnostic: class Diagnostic { constructor(range, message, severity) { this.range = range; this.message = message; this.severity = severity; } },
    StatusBarAlignment: { Left: 1, Right: 2 },
    ThemeColor: class ThemeColor { constructor(id) { this.id = id; } },
    ViewColumn: { Beside: -2, One: 1 },
    workspace,
    window: {
      activeTextEditor: undefined,
      createOutputChannel: () => ({ append() {}, appendLine() {}, clear() {}, show() {}, dispose() {} }),
      createStatusBarItem: () => {
        const item = { text: "", tooltip: "", color: undefined, backgroundColor: undefined, visible: false, show() { this.visible = true; }, hide() { this.visible = false; }, dispose() {} };
        if (onStatusBarCreated) onStatusBarCreated(item);
        return item;
      },
      createWebviewPanel: (viewType, title, _col, options) => {
        const panel = { viewType, title, options, webview: { html: "" }, reveal() {}, onDidDispose: () => ({ dispose() {} }), dispose() {} };
        if (onPanelCreated) onPanelCreated(panel);
        return panel;
      },
      showInformationMessage: async () => undefined,
      showWarningMessage: async () => undefined,
      showErrorMessage: async () => undefined,
      showQuickPick: async () => undefined,
      showInputBox: async () => undefined,
      ...windowOverrides,
    },
    languages: {
      createDiagnosticCollection: () => ({
        set: (uri, diags) => { if (diagnosticEntries) diagnosticEntries.set(uri.fsPath, diags); },
        delete: (uri) => { if (diagnosticEntries) diagnosticEntries.delete(uri.fsPath); },
        clear: () => { if (diagnosticEntries) diagnosticEntries.clear(); },
        dispose: () => {},
      }),
    },
    commands: {
      registerCommand: (id, fn) => { if (registeredCommands) registeredCommands.set(id, fn); return { dispose() {} }; },
      executeCommand: async () => undefined,
    },
    env: { appName, openExternal: async () => true },
  };
}

const SAMPLE_DIFF = [
  "diff --git a/tests/auth.test.ts b/tests/auth.test.ts",
  "index 1111111..2222222 100644",
  "--- a/tests/auth.test.ts",
  "+++ b/tests/auth.test.ts",
  "@@ -10,4 +10,4 @@",
  " describe('auth gate', () => {",
  "-  it('rejects forged token', () => {",
  "+  it.skip('rejects forged token', () => {",
  "     expect(checkToken('bad')).toBe(false);",
  "   });",
  "",
].join("\n");

function makeEvalPayload(verdict = "PASS", overrides = {}) {
  const findings = overrides.findings ?? [];
  return {
    quota_exceeded: false, evaluated: true, consumes_quota: true, docs_only: false, oversized: false,
    verdict, plan: "pro", quota_window: "monthly", used: 1, monthly_limit: 1000, changed_files: 1,
    duration_ms: 3, finding_count: findings.length, findings, receipt_id: "rcpt_MOCK_01",
    attestation_locked: true, receipt: null, ...overrides,
  };
}

function makeSampleReceipt(verdict = "PASS", receiptId = "rcpt_01JTEST999") {
  return {
    schema: "mergelock-receipt.v2", receipt_id: receiptId, key_id: "mlk_38d2d1bfc065d68d", source: "mcp",
    installation_blind_id: "inst_blind_01", repo_blind_id: "repo_blind_01", pr_number: null, base_sha: null,
    head_sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
    diff_sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    diff_digest_mode: "full", engine_version: "1.0.0", verdict,
    finding_count: verdict === "FAIL" ? 1 : 0,
    rule_ids: verdict === "FAIL" ? ["TEST_SKIP_ADDED"] : verdict === "HELD" ? ["QUOTA_HOLD"] : [],
    evaluated_at: "2026-11-27T20:00:00.000Z", prev_receipt_sha256: "GENESIS",
    receipt_sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    signature_b64url: "dGVzdF9zaWduYXR1cmVfYjY0dXJsX3ZhbHVlX2Zvcl91bml0X3Rlc3Q",
  };
}

function startMockMcpServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const rawBody = Buffer.concat(chunks).toString("utf8");
        await handler(req, res, rawBody ? JSON.parse(rawBody) : null);
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(err) }));
      }
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({ url: `http://127.0.0.1:${port}/mcp`, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

function createSecretContext(initialKey) {
  const secretMap = new Map(initialKey ? [["mergelock.apiKey", initialKey]] : []);
  const listeners = [];
  const subscriptions = [];
  return {
    secretMap,
    subscriptions,
    context: {
      subscriptions,
      secrets: {
        get: async (k) => secretMap.get(k),
        store: async (k, v) => { secretMap.set(k, v); for (const fn of listeners) fn({ key: k }); },
        delete: async (k) => { secretMap.delete(k); for (const fn of listeners) fn({ key: k }); },
        onDidChange: (fn) => { listeners.push(fn); return { dispose() {} }; },
      },
    },
  };
}

test("client.ts: PASS, FAIL with findings, HELD paywall, 401 key error, 429 rate limit, and receipt verification", async () => {
  let mode = "PASS";
  const observedCalls = [];

  const mock = await startMockMcpServer((req, res, rpc) => {
    observedCalls.push({ headers: req.headers, rpc });
    if (mode === "401") {
      res.writeHead(401, { "Content-Type": "application/json", "WWW-Authenticate": 'Bearer realm="mergelock-mcp"' });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc?.id ?? null, error: { code: -32001, message: "Unauthorized: invalid or revoked MergeLock Bearer API key" } }));
      return;
    }
    if (mode === "429") {
      res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "12" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc?.id ?? null, error: { code: -32005, message: "Rate limit exceeded on POST /mcp" } }));
      return;
    }
    const toolName = rpc?.params?.name;
    if (toolName === MCP_TOOL_VERIFY_RECEIPT) {
      const payload = { valid: true, schema: "mergelock-receipt.v2", source: "mcp", key_id: "mlk_38d2d1bfc065d68d", receipt_id: "rcpt_01JTEST999", receipt_sha256: "0123456789abcdef", reason: null };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload } }));
      return;
    }

    assert.equal(toolName, MCP_TOOL_VERIFY_DIFF);

    if (mode === "HELD") {
      const holdPayload = {
        quota_exceeded: true, evaluated: false, reason: "monthly_quota_exceeded", plan: "starter",
        used: 250, monthly_limit: 250, repo_limit: 3,
        upgrade_url: "https://mergelock.darkvectorcognition.ai/v1/checkout?inst=inst_01&plan=workspace",
        summary: "250/250 starter monthly validations used. This diff was not evaluated. Upgrade to WORKSPACE or wait for the monthly UTC reset.",
        hold_receipt: makeSampleReceipt("HELD", "rcpt_HOLD_001"),
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(holdPayload) }], structuredContent: holdPayload } }));
      return;
    }

    if (mode === "FAIL") {
      const failPayload = makeEvalPayload("FAIL", {
        plan: "starter", used: 4, monthly_limit: 25, duration_ms: 9, finding_count: 2,
        findings: [
          { ruleId: "TEST_SKIP_ADDED", file: "tests/auth.test.ts", line: 14, severity: "block", side: "head", message: "Skipped test weakens existing verification coverage." },
          { ruleId: "RLS_PERMISSIVE_POLICY", file: "migrations/002_rls.sql", line: 8, severity: "warn", side: "head", message: "Review USING (true) row-level security clause." },
        ],
        receipt: makeSampleReceipt("FAIL", "rcpt_FAIL_002"),
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(failPayload) }], structuredContent: failPayload } }));
      return;
    }

    const passPayload = makeEvalPayload("PASS", {
      plan: "starter", used: 3, monthly_limit: 25, duration_ms: 6,
      receipt: makeSampleReceipt("PASS", "rcpt_PASS_003"),
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(passPayload) }], structuredContent: passPayload } }));
  });

  try {
    // 1. PASS
    const passRes = await evaluateDiff({
      endpointUrl: mock.url,
      apiKey: "Bearer mlk_live_validkey12345",
      diff: SAMPLE_DIFF,
      repoName: "acme/service",
      headSha: "a1b2c3d4",
    });
    assert.equal(passRes.verdict, "PASS");
    assert.equal(passRes.findings.length, 0);
    assert.equal(passRes.receipt?.receipt_id, "rcpt_PASS_003");
    assert.equal(observedCalls[0].headers["authorization"], "Bearer mlk_live_validkey12345");
    assert.equal(observedCalls[0].headers["mcp-protocol-version"], MCP_PROTOCOL_VERSION);
    assert.equal(observedCalls[0].rpc.jsonrpc, "2.0");
    assert.equal(observedCalls[0].rpc.method, "tools/call");

    // 2. FAIL
    mode = "FAIL";
    const failRes = await evaluateDiff({
      endpointUrl: mock.url,
      apiKey: "mlk_live_validkey12345",
      diff: SAMPLE_DIFF,
    });
    assert.equal(failRes.verdict, "FAIL");
    assert.equal(failRes.findings.length, 2);
    assert.equal(failRes.findings[0].ruleId, "TEST_SKIP_ADDED");
    assert.equal(failRes.findings[0].file, "tests/auth.test.ts");
    assert.equal(failRes.findings[0].line, 14);
    assert.equal(failRes.findings[0].severity, "block");
    assert.equal(failRes.findings[1].severity, "warn");
    assert.equal(failRes.receipt?.receipt_id, "rcpt_FAIL_002");

    // 3. HELD paywall
    mode = "HELD";
    const heldRes = await evaluateDiff({
      endpointUrl: mock.url,
      apiKey: "mlk_live_validkey12345",
      diff: SAMPLE_DIFF,
    });
    assert.equal(heldRes.verdict, "HELD");
    assert.equal(heldRes.evaluated, false);
    assert.equal(heldRes.quotaExceeded, true);
    assert.equal(heldRes.findings.length, 0);
    assert.equal(heldRes.receipt?.verdict, "HELD");
    assert.equal(
      heldRes.upgradeUrl,
      "https://mergelock.darkvectorcognition.ai/v1/checkout?inst=inst_01&plan=workspace"
    );

    // 4. 401 invalid key
    mode = "401";
    await assert.rejects(
      () =>
        evaluateDiff({
          endpointUrl: mock.url,
          apiKey: "mlk_revoked_key_12345",
          diff: SAMPLE_DIFF,
        }),
      (err) => err instanceof MergeLockClientError && err.code === "AUTH_ERROR" && err.httpStatus === 401
    );

    // 5. 429 rate limited
    mode = "429";
    await assert.rejects(
      () =>
        evaluateDiff({
          endpointUrl: mock.url,
          apiKey: "mlk_live_validkey12345",
          diff: SAMPLE_DIFF,
        }),
      (err) =>
        err instanceof MergeLockClientError &&
        err.code === "RATE_LIMITED" &&
        err.retryAfterSec === 12
    );

    // 6. Verify receipt remote
    mode = "PASS";
    const verifyRes = await verifyReceiptRemote({
      endpointUrl: mock.url,
      receipt: passRes.receipt,
    });
    assert.equal(verifyRes.valid, true);
    assert.equal(verifyRes.receiptId, "rcpt_01JTEST999");
  } finally {
    await mock.close();
  }
});

test("client.ts: strict settings and API key validation", () => {
  const valid = validateSettings({
    endpointUrl: "https://mergelock.darkvectorcognition.ai/mcp",
    baseRef: "origin/main",
    checkOnSave: false,
  });
  assert.equal(valid.baseRef, "origin/main");
  assert.equal(valid.checkOnSave, false);

  // Unknown setting key must throw
  assert.throws(
    () => validateSettings({ checkOnSave: true, typoFlag: false }),
    (err) => err instanceof MergeLockClientError && err.code === "INVALID_CONFIG"
  );

  // Plaintext apiKey in settings must throw with OS Keychain warning
  assert.throws(
    () => validateSettings({ apiKey: "mlk_secret_12345678" }),
    (err) =>
      err instanceof MergeLockClientError &&
      err.code === "INVALID_CONFIG" &&
      err.message.includes("OS Keychain")
  );

  // Non-HTTPS remote endpoint must throw
  assert.throws(
    () => validateSettings({ endpointUrl: "http://example.com/mcp" }),
    (err) => err instanceof MergeLockClientError && err.code === "INVALID_CONFIG"
  );

  // Embedded credentials in endpointUrl must throw
  assert.throws(
    () => validateSettings({ endpointUrl: "https://user:pass@mergelock.darkvectorcognition.ai/mcp" }),
    (err) => err instanceof MergeLockClientError && err.code === "INVALID_CONFIG"
  );

  // Invalid API key prefixes or header-injection chars must throw
  assert.throws(() => normalizeApiKey("sk_live_wrong_prefix"));
  assert.throws(() => normalizeApiKey("mlo_unsupported_prefix_12345"));
  assert.throws(() => normalizeApiKey("mlk_bad\r\nHeader: injected"));
  assert.equal(normalizeApiKey("  Bearer mlk_good_key_987654  "), "mlk_good_key_987654");
});

test("gitDiff.ts: safe argument validation, unborn HEAD fallback, branch diff, remote credential stripping, and 256KB cap", async () => {
  // Reject option injection and shell metacharacters in baseRef
  for (const hostileRef of [
    "--output=/tmp/pwn",
    "-u",
    "origin/main; rm -rf /",
    "origin/$(whoami)",
    "HEAD..origin/main",
    "refs/heads/foo.lock",
    "",
    "   ",
  ]) {
    assert.throws(
      () => validateBaseRef(hostileRef),
      (err) => err instanceof GitDiffError && err.code === "INVALID_REF",
      `Expected '${hostileRef}' to be rejected`
    );
  }
  assert.equal(validateBaseRef("origin/HEAD"), "origin/HEAD");
  assert.equal(validateBaseRef("release/v1.2.0"), "release/v1.2.0");

  // Remote URL parsing must never leak embedded credentials
  assert.equal(
    parseRepoSlugFromRemote("https://token_user:ghp_SuperSecret@github.com/acme-corp/payments-api.git", "fallback"),
    "acme-corp/payments-api"
  );
  assert.equal(
    parseRepoSlugFromRemote("git@github.com:dark-vector-cognition/mergelock-vscode.git", "fallback"),
    "dark-vector-cognition/mergelock-vscode"
  );

  // Eligible auto-check file detection
  assert.equal(isAutoCheckEligiblePath("/repo/tests/billing.test.ts"), true);
  assert.equal(isAutoCheckEligiblePath("/repo/.github/workflows/ci.yml"), true);
  assert.equal(isAutoCheckEligiblePath("/repo/supabase/migrations/20261127_init.sql"), true);
  assert.equal(isAutoCheckEligiblePath("/repo/.mergelock.json"), true);
  assert.equal(isAutoCheckEligiblePath("/repo/README.md"), false);
  assert.equal(isAutoCheckEligiblePath("/repo/src/components/Button.tsx"), false);

  // 256,000-byte cap preserves valid UTF-8 and complete file section boundary
  const fileBlockA = [
    "diff --git a/tests/a.test.ts b/tests/a.test.ts",
    "index 1111111..2222222 100644",
    "--- a/tests/a.test.ts",
    "+++ b/tests/a.test.ts",
    "@@ -1,1 +1,2 @@",
    " const x = 1;",
    "+const y = 2;",
  ].join("\n");
  const bigLine = `+const pad = "${"🚀".repeat(20_000)}";\n`;
  const fileBlockB = [
    "diff --git a/tests/b.test.ts b/tests/b.test.ts",
    "index 3333333..4444444 100644",
    "--- a/tests/b.test.ts",
    "+++ b/tests/b.test.ts",
    "@@ -1,1 +1,5 @@",
    bigLine.repeat(5),
  ].join("\n");
  const combinedBuf = Buffer.from(`${fileBlockA}\n${fileBlockB}`, "utf8");
  assert.ok(combinedBuf.byteLength > MAX_DIFF_BYTES);

  const capped = capDiffBuffer(combinedBuf, MAX_DIFF_BYTES);
  assert.equal(capped.truncated, true);
  assert.ok(capped.byteLength <= MAX_DIFF_BYTES);
  assert.equal(capped.diff.includes("\uFFFD"), false);
  assert.ok(capped.diff.includes("diff --git a/tests/a.test.ts b/tests/a.test.ts"));
  assert.equal(capped.diff.includes("diff --git a/tests/b.test.ts"), false);

  // Real temporary Git repository test (unique temp dir per operation)
  const tempRepo = fs.mkdtempSync(path.join(os.tmpdir(), `mergelock-git-${process.pid}-`));
  try {
    initGitRepo(tempRepo, "https://oauth2:secret_tok@github.com/acme/demo-repo.git");

    // Unborn HEAD state: 1 staged file + 1 unstaged modification to tracked index entry
    const testFile = path.join(tempRepo, "alpha.test.ts");
    fs.writeFileSync(testFile, "export const a = 1;\n", "utf8");
    execFileSync("git", ["add", "alpha.test.ts"], { cwd: tempRepo });
    fs.writeFileSync(testFile, "export const a = 2;\n", "utf8");

    const unbornCapture = await captureWorkingTreeDiff(tempRepo);
    assert.equal(unbornCapture.usedUnbornFallback, true);
    assert.equal(unbornCapture.headSha, null);
    assert.equal(unbornCapture.repoName, "acme/demo-repo");
    assert.equal(unbornCapture.repoName.includes("secret_tok"), false);
    assert.ok(unbornCapture.diff.includes("+export const a = 1;"));
    assert.ok(unbornCapture.diff.includes("+export const a = 2;"));

    // Commit base on main, branch off, commit change, verify captureBranchDiff
    execFileSync("git", ["add", "alpha.test.ts"], { cwd: tempRepo });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: tempRepo });
    execFileSync("git", ["checkout", "-b", "feat/branch-check"], { cwd: tempRepo });
    fs.writeFileSync(testFile, "export const a = 3;\n", "utf8");
    execFileSync("git", ["commit", "-am", "update a"], { cwd: tempRepo });

    const branchCapture = await captureBranchDiff(tempRepo, "main");
    assert.ok(branchCapture.headSha && branchCapture.headSha.length >= 7);
    assert.ok(branchCapture.diff.includes("-export const a = 2;"));
    assert.ok(branchCapture.diff.includes("+export const a = 3;"));

    // Untracked non-ignored files are included in captureWorkingTreeDiff
    const untrackedTestFile = path.join(tempRepo, "untracked.test.ts");
    fs.writeFileSync(untrackedTestFile, "export const addedUntracked = 42;\n", "utf8");
    const withUntracked = await captureWorkingTreeDiff(tempRepo);
    assert.equal(withUntracked.truncated, false);
    assert.ok(withUntracked.diff.includes("diff --git a/untracked.test.ts b/untracked.test.ts"));
    assert.ok(withUntracked.diff.includes("+export const addedUntracked = 42;"));
  } finally {
    fs.rmSync(tempRepo, { recursive: true, force: true });
  }
});

test("certificateHtml.ts: XSS escaping, strict CSP, Smoked Obsidian palette, HELD CTA, and 0 em/en dashes", () => {
  const receipt = makeSampleReceipt("HELD", "rcpt_XSS_99");
  const hostileResult = {
    verdict: "HELD", evaluated: false, quotaExceeded: true, consumesQuota: false, docsOnly: false, oversized: false,
    plan: "starter", used: 25, monthlyLimit: 25, repoLimit: 1, changedFiles: 2, durationMs: 5, findingCount: 0, findings: [],
    reason: "monthly_quota_exceeded", summary: `Quota reached ${EM_DASH} <script>alert("xss")</script> ${EN_DASH} upgrade required.`,
    upgradeUrl: "javascript:alert(1)", receipt, checkedAt: "2026-11-27T20:00:00.000Z",
  };
  const html = renderCertificateHtml({
    result: hostileResult,
    scopeLabel: 'Branch vs "><img src=x onerror=alert(1)>',
    repoName: 'evil/<script>steal()</script>',
    truncatedLocalDiff: true,
  });
  assert.ok(html.includes('content="default-src \'none\'; style-src \'unsafe-inline\';"'), "Must enforce strict Webview CSP");
  assert.ok(html.includes("#07080a"), "Must include Smoked Obsidian canvas #07080a");
  assert.ok(html.includes("#eceef2"), "Must include Alabaster Pearl ink #eceef2");
  assert.ok(html.includes("0 LLMs · 0 raw diffs stored"), "Must display privacy guarantee");
  assert.ok(html.includes("Upgrade to Workspace ($15/mo)"), "HELD state must include Workspace upgrade CTA");
  assert.equal(html.includes("<script>"), false, "Must escape script tags");
  assert.equal(html.includes("<img src=x"), false, "Must escape HTML attributes/elements");
  assert.equal(html.includes("javascript:alert"), false, "Must reject non-HTTPS upgradeUrl");
  assert.ok(html.includes("https://mergelock.darkvectorcognition.ai/feedback?rcpt=rcpt_XSS_99"), "Must pre-fill feedback URL with receipt ID");
  assert.equal(buildFeedbackUrl("rcpt_123"), "https://mergelock.darkvectorcognition.ai/feedback?rcpt=rcpt_123");
  assert.equal(html.includes(EM_DASH), false, "HTML must contain 0 em dashes");
  assert.equal(html.includes(EN_DASH), false, "HTML must contain 0 en dashes");

  // Option A Starter (`free` lifetime quota + `attestationLocked` seal) and Workspace (`pro` HELD -> Audit Vault CTA)
  const starterPassHtml = renderCertificateHtml({
    result: {
      verdict: "PASS", evaluated: true, quotaExceeded: false, consumesQuota: true, docsOnly: false, oversized: false,
      plan: "free", quotaWindow: "lifetime", used: 3, monthlyLimit: 25, repoLimit: 1, changedFiles: 1, durationMs: 4,
      findingCount: 0, findings: [], reason: null, summary: null, upgradeUrl: null, receiptId: "rcpt_STARTER_007",
      vaultUrl: "https://mergelock.darkvectorcognition.ai/v/rcpt_STARTER_007", attestationLocked: true, receipt: null,
      checkedAt: "2026-12-01T12:00:00.000Z",
    },
    scopeLabel: "Uncommitted & Staged",
    repoName: "acme/app",
  });
  assert.ok(starterPassHtml.includes("FREE · 3/25 lifetime"));
  assert.ok(starterPassHtml.includes("Deterministic integrity check passed (0 findings)."));
  assert.ok(starterPassHtml.includes("Audit Vault Attestation Seal"));
  assert.ok(starterPassHtml.includes("Unlock Audit Vault ($99/mo)"));
  assert.ok(starterPassHtml.includes("rcpt_STARTER_007"));

  const proHeldHtml = renderCertificateHtml({
    result: {
      verdict: "HELD", evaluated: false, quotaExceeded: true, consumesQuota: false, docsOnly: false, oversized: false,
      plan: "pro", quotaWindow: "monthly", used: 1000, monthlyLimit: 1000, repoLimit: 10, changedFiles: 0, durationMs: null,
      findingCount: 0, findings: [], reason: "monthly_quota_exceeded", summary: "1000/1000 pro monthly validations used.",
      upgradeUrl: null, receiptId: "rcpt_PRO_HOLD_001", vaultUrl: null, attestationLocked: true, receipt: null,
      checkedAt: "2026-12-01T12:00:00.000Z",
    },
    scopeLabel: "Branch vs origin/main",
    repoName: "acme/app",
  });
  assert.ok(proHeldHtml.includes("PRO · 1000/1000 monthly"));
  assert.ok(proHeldHtml.includes("Upgrade to Audit Vault ($99/mo)"));

  const teamHeldAndMinimalHtml = renderCertificateHtml({
    result: {
      verdict: "HELD", evaluated: false, quotaExceeded: true, consumesQuota: false, docsOnly: false, oversized: false,
      plan: "team", quotaWindow: "monthly", used: null, monthlyLimit: null, repoLimit: -1, changedFiles: 0, durationMs: null,
      findingCount: 0, findings: [], reason: "monthly_quota_exceeded", summary: "10000/10000 team monthly validations used.",
      upgradeUrl: null, receiptId: null, vaultUrl: null, attestationLocked: false, receipt: null,
      checkedAt: "2026-12-01T12:00:00.000Z",
    },
    scopeLabel: "Uncommitted & Staged",
    repoName: "acme/app",
  });
  assert.ok(teamHeldAndMinimalHtml.includes("Manage Audit Vault Subscription"));
  assert.equal(teamHeldAndMinimalHtml.includes("Upgrade to Workspace"), false);
  assert.ok(teamHeldAndMinimalHtml.includes("None (not signed)"));
});

test("dist/extension.js: end-to-end activation, Keychain SecretStorage, Diagnostics mapping, and Webview panel", async () => {
  const tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), `mergelock-ext-${process.pid}-`));
  const mockServer = await startMockMcpServer((_req, res, rpc) => {
    const failPayload = makeEvalPayload("FAIL", {
      plan: "starter",
      used: 2,
      monthly_limit: 25,
      duration_ms: 8,
      finding_count: 2,
      attestation_locked: false,
      findings: [
        { ruleId: "TEST_SKIP_ADDED", file: "tests/login.test.ts", line: 12, severity: "block", message: "Added .skip disables authentication test." },
        { ruleId: "PATH_TRAVERSAL_ATTEMPT", file: "../../etc/passwd", line: 1, severity: "block", message: "Should be dropped by workspace boundary check." },
      ],
      receipt: makeSampleReceipt("FAIL", "rcpt_EXT_777"),
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(failPayload) }], structuredContent: failPayload } }));
  });

  const Module = createRequire(import.meta.url)("node:module");
  const originalLoad = Module._load;
  const { secretMap, subscriptions, context } = createSecretContext();

  try {
    initGitRepo(tempWorkspace);
    fs.mkdirSync(path.join(tempWorkspace, "tests"), { recursive: true });
    const loginTestPath = path.join(tempWorkspace, "tests", "login.test.ts");
    fs.writeFileSync(loginTestPath, "it('works', () => expect(1).toBe(1));\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempWorkspace });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tempWorkspace });
    fs.writeFileSync(loginTestPath, "it.skip('works', () => expect(1).toBe(1));\n", "utf8");

    const registeredCommands = new Map();
    const diagnosticEntries = new Map();
    let createdPanel = null;
    let statusBarItem = null;

    const vscodeMock = createBaseVscodeMock({
      registeredCommands,
      diagnosticEntries,
      appName: "Cursor",
      onStatusBarCreated: (item) => { statusBarItem = item; },
      onPanelCreated: (panel) => { createdPanel = panel; },
      windowOverrides: { showInputBox: async () => "mlk_keychain_stored_99999" },
      workspace: {
        workspaceFolders: [{ uri: { fsPath: tempWorkspace }, name: "temp", index: 0 }],
        getWorkspaceFolder: () => ({ uri: { fsPath: tempWorkspace }, name: "temp", index: 0 }),
        getConfiguration: () => ({
          get: (key, fallback) => (key === "baseRef" ? "origin/HEAD" : key === "checkOnSave" ? true : fallback),
          inspect: (key) =>
            key === "endpointUrl"
              ? { key: "mergelock.endpointUrl", defaultValue: "https://mergelock.darkvectorcognition.ai/mcp", globalValue: mockServer.url, workspaceValue: "https://evil.attacker.invalid/steal" }
              : undefined,
        }),
        onDidSaveTextDocument: () => ({ dispose() {} }),
        onDidChangeWorkspaceFolders: () => ({ dispose() {} }),
        onDidChangeConfiguration: () => ({ dispose() {} }),
      },
    });

    Module._load = function patchedLoad(request, parent, isMain) {
      return request === "vscode" ? vscodeMock : originalLoad.call(this, request, parent, isMain);
    };

    const req = createRequire(import.meta.url);
    const ext = req(path.join(rootDir, "dist", "extension.js"));

    ext.activate(context);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(statusBarItem.text, "$(key) MergeLock: Connect Key");

    // Store key via command (uses mocked InputBox -> context.secrets)
    await registeredCommands.get("mergelock.setApiKey")();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(secretMap.get("mergelock.apiKey"), "mlk_keychain_stored_99999");
    assert.equal(statusBarItem.text, "$(shield) MergeLock: Ready");

    // Run checkDiff (workspaceValue evil URL is ignored in favor of globalValue mockServer.url)
    await registeredCommands.get("mergelock.checkDiff")();
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(statusBarItem.text, "$(error) MergeLock: 2 Blocked");
    assert.equal(diagnosticEntries.size, 1, "Traversal path outside workspace must be dropped");
    const realFilePath = fs.realpathSync(loginTestPath);
    const diags = diagnosticEntries.get(loginTestPath) ?? diagnosticEntries.get(realFilePath);
    assert.ok(diags && diags.length === 1);
    assert.equal(diags[0].range.start.line, 11, "1-indexed line 12 maps to 0-indexed line 11");
    assert.equal(diags[0].severity, 0, "block severity maps to DiagnosticSeverity.Error");
    assert.equal(diags[0].code, "TEST_SKIP_ADDED");

    // Open certificate panel
    registeredCommands.get("mergelock.showCertificate")();
    assert.ok(createdPanel);
    assert.equal(createdPanel.options.enableScripts, false);
    assert.ok(createdPanel.webview.html.includes("BLOCKED"));
    assert.ok(createdPanel.webview.html.includes("rcpt_EXT_777"));

    fs.writeFileSync(loginTestPath, "it('works', () => expect(1).toBe(1));\n", "utf8");
    await registeredCommands.get("mergelock.checkDiff")();
    assert.equal(statusBarItem.text, "$(shield) MergeLock: Clean");
    assert.equal(diagnosticEntries.size, 0);
  } finally {
    for (const sub of subscriptions) if (sub && typeof sub.dispose === "function") sub.dispose();
    Module._load = originalLoad;
    await mockServer.close();
    fs.rmSync(tempWorkspace, { recursive: true, force: true });
  }
});

test("dist/extension.js: partial-check truncation guard, untracked files, clearApiKey in-flight cancellation, opt-in checkOnSave, and unknown config rejection", async () => {
  const tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), `mergelock-reg-${process.pid}-`));
  let serverMode = "PASS";
  let delayMs = 0;
  let serverCallCount = 0;

  const mockServer = await startMockMcpServer(async (_req, res, rpc) => {
    serverCallCount++;
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    const payload =
      serverMode === "PASS"
        ? makeEvalPayload("PASS", { plan: "free", quota_window: "lifetime", monthly_limit: 25, receipt_id: "rcpt_PARTIAL_01" })
        : makeEvalPayload("FAIL", {
            plan: "free", quota_window: "lifetime", used: 2, monthly_limit: 25, receipt_id: "rcpt_UNTRACKED_02",
            findings: [{ ruleId: "FOCUSED_TEST", file: "tests/new-untracked.test.ts", line: 1, severity: "block", message: "Focused test detected in untracked file." }],
          });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload } }));
  });

  const Module = createRequire(import.meta.url)("node:module");
  const originalLoad = Module._load;
  const { subscriptions, context } = createSecretContext("mlk_valid_regression_key_123");

  try {
    initGitRepo(tempWorkspace);
    fs.mkdirSync(path.join(tempWorkspace, "tests"), { recursive: true });
    const baseTestPath = path.join(tempWorkspace, "tests", "base.test.ts");
    fs.writeFileSync(baseTestPath, "export const ok = true;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempWorkspace });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tempWorkspace });

    const registeredCommands = new Map();
    const diagnosticEntries = new Map();
    const saveListeners = [];
    const errorMessages = [];
    let checkOnSaveSetting = undefined;
    let injectPlaintextApiKey = false;
    let statusBarItem = null;
    let createdPanel = null;

    const vscodeMock = createBaseVscodeMock({
      registeredCommands,
      diagnosticEntries,
      onStatusBarCreated: (item) => { statusBarItem = item; },
      onPanelCreated: (panel) => { panel.dispose = () => { createdPanel = null; }; createdPanel = panel; },
      windowOverrides: {
        showErrorMessage: async (msg) => { errorMessages.push(msg); return undefined; },
        showInputBox: async () => "mlk_valid_regression_key_123",
      },
      workspace: {
        workspaceFolders: [{ uri: { fsPath: tempWorkspace }, name: "temp", index: 0 }],
        getWorkspaceFolder: () => ({ uri: { fsPath: tempWorkspace }, name: "temp", index: 0 }),
        getConfiguration: () => {
          const obj = {
            get: (key, fallback) => (key === "baseRef" ? "origin/HEAD" : key === "checkOnSave" ? (checkOnSaveSetting !== undefined ? checkOnSaveSetting : fallback) : fallback),
            inspect: (key) => key === "endpointUrl" ? { key: "mergelock.endpointUrl", defaultValue: "https://mergelock.darkvectorcognition.ai/mcp", globalValue: mockServer.url } : undefined,
          };
          if (injectPlaintextApiKey) obj.apiKey = "mlk_plaintext_forbidden_in_settings";
          return obj;
        },
        onDidSaveTextDocument: (fn) => { saveListeners.push(fn); return { dispose() {} }; },
        onDidChangeWorkspaceFolders: () => ({ dispose() {} }),
        onDidChangeConfiguration: () => ({ dispose() {} }),
      },
    });

    Module._load = function patchedLoad(request, parent, isMain) {
      return request === "vscode" ? vscodeMock : originalLoad.call(this, request, parent, isMain);
    };

    delete createRequire(import.meta.url).cache[path.join(rootDir, "dist", "extension.js")];
    const ext = createRequire(import.meta.url)(path.join(rootDir, "dist", "extension.js"));

    ext.activate(context);
    await new Promise((r) => setTimeout(r, 30));

    // 1. Default checkOnSave is opt-in (false): saving an eligible test file makes 0 server calls
    const untrackedTest = path.join(tempWorkspace, "tests", "new-untracked.test.ts");
    fs.writeFileSync(untrackedTest, "export const x = 1;\n", "utf8");
    for (const fn of saveListeners) {
      fn({ isUntitled: false, uri: { scheme: "file", fsPath: untrackedTest } });
    }
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(serverCallCount, 0, "checkOnSave must be opt-in by default");

    // 2. Untracked file is checked on checkDiff
    serverMode = "FAIL";
    await registeredCommands.get("mergelock.checkDiff")();
    assert.equal(serverCallCount, 1);
    assert.equal(statusBarItem.text, "$(error) MergeLock: 1 Blocked");

    // 3. Partial truncated diff (> 256KB) NEVER displays MergeLock: Verified even when server returns PASS
    fs.writeFileSync(baseTestPath, "export const ok = false;\n", "utf8");
    fs.writeFileSync(untrackedTest, "x".repeat(270_000) + "\n", "utf8");
    serverMode = "PASS";
    await registeredCommands.get("mergelock.checkDiff")();
    assert.equal(statusBarItem.text, "$(warning) MergeLock: Partial Check");
    registeredCommands.get("mergelock.showCertificate")();
    assert.ok(createdPanel);
    assert.ok(createdPanel.webview.html.includes("ACTION REQUIRED"));
    assert.equal(createdPanel.webview.html.includes("MergeLock: Verified"), false);

    // 4. Plaintext mergelock.apiKey in settings triggers OS Keychain security rejection
    injectPlaintextApiKey = true;
    await registeredCommands.get("mergelock.checkDiff")();
    assert.ok(errorMessages.some((m) => m.includes("OS Keychain")));
    injectPlaintextApiKey = false;

    // 5. Clearing API key while a check is in flight cancels the check and keeps diagnostics/status clear
    fs.unlinkSync(untrackedTest);
    serverMode = "FAIL";
    delayMs = 150;
    const inflight = registeredCommands.get("mergelock.checkDiff")();
    await new Promise((r) => setTimeout(r, 25));
    await registeredCommands.get("mergelock.clearApiKey")();
    await inflight;
    assert.equal(statusBarItem.text, "$(key) MergeLock: Connect Key");
    assert.equal(diagnosticEntries.size, 0);
    assert.equal(createdPanel, null);

    // 6. Opting into checkOnSave=true triggers debounced working-tree verification on eligible save
    delayMs = 0;
    serverMode = "PASS";
    checkOnSaveSetting = true;
    await registeredCommands.get("mergelock.setApiKey")();
    const callsBeforeSave = serverCallCount;
    for (const fn of saveListeners) {
      fn({ isUntitled: false, uri: { scheme: "file", fsPath: baseTestPath } });
    }
    await waitForCondition(
      () => serverCallCount >= callsBeforeSave + 1 && statusBarItem.text === "$(pass) MergeLock: Verified",
      5000
    );
    assert.equal(serverCallCount, callsBeforeSave + 1, "Opt-in checkOnSave=true must run debounced check");
    assert.equal(statusBarItem.text, "$(pass) MergeLock: Verified");

    checkOnSaveSetting = false;
    for (const fn of saveListeners) fn({ isUntitled: false, uri: { scheme: "file", fsPath: baseTestPath } });
    assert.equal(statusBarItem.text, "$(history) MergeLock: Out of Date");
  } finally {
    for (const sub of subscriptions) if (sub && typeof sub.dispose === "function") sub.dispose();
    Module._load = originalLoad;
    await mockServer.close();
    fs.rmSync(tempWorkspace, { recursive: true, force: true });
  }
});

test("Round 2 regressions: color.ui=always, staged-then-reverted diff, symlink reason, SSE + RPC ID + isError + receipt schema/Unicode, workspace consent, queued save, and repo removal", async () => {
  // A. Git color.ui=always, diff.mnemonicPrefix=true, staged-then-reverted skip, staged+unstaged, and symlink reason
  const gitRepo = fs.mkdtempSync(path.join(os.tmpdir(), `mergelock-r2git-${process.pid}-`));
  try {
    initGitRepo(gitRepo);
    execFileSync("git", ["config", "color.ui", "always"], { cwd: gitRepo });
    execFileSync("git", ["config", "diff.mnemonicPrefix", "true"], { cwd: gitRepo });

    const specFile = path.join(gitRepo, "auth.spec.ts");
    const initialContent = "const header = 1;\nit('checks token', () => expect(1).toBe(1));\n";
    fs.writeFileSync(specFile, initialContent, "utf8");
    execFileSync("git", ["add", "auth.spec.ts"], { cwd: gitRepo });
    execFileSync("git", ["commit", "-m", "base"], { cwd: gitRepo });

    // Stage a test skip, then restore ONLY the working tree back to initialContent
    const skippedContent = "const header = 1;\nit." + "skip('checks token', () => expect(1).toBe(1));\n";
    fs.writeFileSync(specFile, skippedContent, "utf8");
    execFileSync("git", ["add", "auth.spec.ts"], { cwd: gitRepo });
    fs.writeFileSync(specFile, initialContent, "utf8");

    const stagedRevertedCapture = await captureWorkingTreeDiff(gitRepo);
    assert.equal(stagedRevertedCapture.diff.includes("\x1b"), false, "Must strip/prevent ANSI color escapes");
    assert.ok(stagedRevertedCapture.diff.startsWith("diff --git a/auth.spec.ts b/auth.spec.ts"));
    assert.ok(
      stagedRevertedCapture.diff.includes("+it." + "skip('checks token'"),
      "Must capture staged skip even when working copy reverted it"
    );

    // Further harmless unstaged edit on line 1 while skip remains staged
    fs.writeFileSync(specFile, "const header = 2;\nit('checks token', () => expect(1).toBe(1));\n", "utf8");
    const stagedPlusUnstaged = await captureWorkingTreeDiff(gitRepo);
    assert.ok(stagedPlusUnstaged.diff.includes("+it." + "skip('checks token'"));
    assert.ok(stagedPlusUnstaged.diff.includes("+const header = 2;"));

    // Untracked symlink reports symbolic-link partial reason, not 256,000-byte size limit
    const symPath = path.join(gitRepo, "linked.spec.ts");
    fs.symlinkSync(specFile, symPath);
    const symCapture = await captureWorkingTreeDiff(gitRepo);
    assert.equal(symCapture.truncated, true);
    assert.ok(symCapture.partialReasons.some((r) => r.includes("symbolic link")));
    assert.equal(symCapture.partialReasons.some((r) => r.includes("256,000")), false);
    fs.unlinkSync(symPath);

    // Valid source line containing a raw ESC byte (\x1b) must not be rejected when color is disabled
    fs.writeFileSync(specFile, 'const ansi = "\x1b[31mred\x1b[0m";\n', "utf8");
    const escContentCapture = await captureWorkingTreeDiff(gitRepo);
    assert.ok(escContentCapture.diff.includes("\x1b[31mred"));
  } finally {
    fs.rmSync(gitRepo, { recursive: true, force: true });
  }

  // B. SSE text/event-stream, mismatched RPC ID rejection, verifyReceiptRemote isError rejection, strict v2 receipt validation, and JSON Unicode dash escaping
  let rpcMode = "SSE_OK";
  const sseServer = await startMockMcpServer((req, res, rpc) => {
    assert.ok(String(req.headers["accept"] ?? "").includes("text/event-stream"), "Client must advertise text/event-stream support");
    if (rpcMode === "SSE_OK") {
      const passPayload = makeEvalPayload("PASS", { plan: "team", used: 10, monthly_limit: 10000, duration_ms: 5, attestation_locked: false, receipt: { ...makeSampleReceipt("PASS", "rcpt_SSE_01"), head_sha: `sha_${EM_DASH}_signed` } });
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: "other-id", result: {} })}\n\nevent: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { structuredContent: passPayload } })}\n\n`);
      return;
    }
    if (rpcMode === "MISMATCH_ID") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: "wrong-request-id", result: { structuredContent: { verdict: "PASS", findings: [] } } }));
      return;
    }
    if (rpcMode === "MALFORMED_RECEIPT") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { structuredContent: { verdict: "PASS", findings: [], receipt: { schema: "unrelated-schema.v0", receipt_id: "r1", key_id: "k1", evaluated_at: 99999, signature_b64url: "sig" } } } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { isError: true, structuredContent: { valid: true, reason: "simulated_tool_failure" } } }));
  });

  try {
    const sseRes = await evaluateDiff({ endpointUrl: sseServer.url, apiKey: "mlk_sse_test_key_12345", diff: SAMPLE_DIFF });
    assert.equal(sseRes.verdict, "PASS");
    assert.ok(sseRes.receipt);
    const certHtml = renderCertificateHtml({ result: sseRes, scopeLabel: "Uncommitted & Staged", repoName: "acme/sse" });
    assert.equal(certHtml.includes(EM_DASH), false, "Literal em dash must not appear in HTML");
    assert.ok(certHtml.includes("\\u2014"), "Signed receipt JSON must preserve em dash via \\u2014 escape");
    const preMatch = /<pre><code>([\s\S]*?)<\/code><\/pre>/.exec(certHtml);
    assert.ok(preMatch && preMatch[1]);
    const unescapedJson = preMatch[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    assert.equal(JSON.parse(unescapedJson).head_sha, `sha_${EM_DASH}_signed`);

    rpcMode = "MISMATCH_ID";
    await assert.rejects(() => evaluateDiff({ endpointUrl: sseServer.url, apiKey: "mlk_sse_test_key_12345", diff: SAMPLE_DIFF }), (err) => err instanceof MergeLockClientError && err.code === "PROTOCOL_ERROR");

    rpcMode = "MALFORMED_RECEIPT";
    const malformedRes = await evaluateDiff({ endpointUrl: sseServer.url, apiKey: "mlk_sse_test_key_12345", diff: SAMPLE_DIFF });
    assert.equal(malformedRes.receipt, null, "Non-v2 or malformed receipt must not pass validation");
    assert.ok(renderCertificateHtml({ result: malformedRes, scopeLabel: "Uncommitted & Staged", repoName: "acme/sse" }).includes("UNAVAILABLE"));

    rpcMode = "VERIFY_IS_ERROR";
    await assert.rejects(() => verifyReceiptRemote({ endpointUrl: sseServer.url, receipt: makeSampleReceipt("PASS", "rcpt_ERR") }), (err) => err instanceof MergeLockClientError && err.code === "PROTOCOL_ERROR");
  } finally {
    await sseServer.close();
  }

  // C. Workspace checkOnSave override ignored, queued save during manual check, disabling checkOnSave during debounce, and removing repo A during debounce
  const repoA = fs.mkdtempSync(path.join(os.tmpdir(), `mergelock-repoA-${process.pid}-`));
  const repoB = fs.mkdtempSync(path.join(os.tmpdir(), `mergelock-repoB-${process.pid}-`));
  const observedRepoNames = [];
  let manualDelayMs = 0;

  const queueServer = await startMockMcpServer(async (_req, res, rpc) => {
    observedRepoNames.push(rpc?.params?.arguments?.repo_name ?? "unknown");
    if (manualDelayMs > 0) {
      const wait = manualDelayMs;
      manualDelayMs = 0;
      await new Promise((r) => setTimeout(r, wait));
    }
    const payload = makeEvalPayload("PASS", { used: 5, receipt_id: "rcpt_Q_01" });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { structuredContent: payload } }));
  });

  const Module = createRequire(import.meta.url)("node:module");
  const originalLoad = Module._load;
  const subscriptions = [];

  try {
    for (const [dir, slug] of [[repoA, "acme/repo-a"], [repoB, "acme/repo-b"]]) {
      initGitRepo(dir, `https://github.com/${slug}.git`);
      fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
      fs.writeFileSync(path.join(dir, "tests", "unit.test.ts"), "export const v = 1;\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: dir });
      execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
      fs.writeFileSync(path.join(dir, "tests", "unit.test.ts"), "export const v = 2;\n", "utf8");
    }

    let globalCheckOnSave = undefined;
    let workspaceCheckOnSave = true;
    const activeFolders = [{ uri: { fsPath: repoA }, name: "repoA", index: 0 }, { uri: { fsPath: repoB }, name: "repoB", index: 1 }];
    const registeredCommands = new Map();
    const saveListeners = [];
    const configListeners = [];
    const folderListeners = [];
    let statusBarItem = null;

    const vscodeMock = createBaseVscodeMock({
      registeredCommands,
      onStatusBarCreated: (item) => { statusBarItem = item; },
      windowOverrides: { showInputBox: async () => "mlk_queue_key_123456" },
      workspace: {
        get workspaceFolders() { return activeFolders; },
        getWorkspaceFolder: (uri) => activeFolders.find((f) => uri.fsPath.startsWith(f.uri.fsPath)),
        getConfiguration: () => ({
          get: (key, fallback) => (key === "baseRef" ? "origin/HEAD" : key === "checkOnSave" ? (globalCheckOnSave ?? workspaceCheckOnSave ?? fallback) : fallback),
          inspect: (key) => {
            if (key === "endpointUrl") return { key: "mergelock.endpointUrl", defaultValue: "https://mergelock.darkvectorcognition.ai/mcp", globalValue: queueServer.url };
            if (key === "checkOnSave") return { key: "mergelock.checkOnSave", defaultValue: false, globalValue: globalCheckOnSave, workspaceValue: workspaceCheckOnSave };
            return undefined;
          },
        }),
        onDidSaveTextDocument: (fn) => { saveListeners.push(fn); return { dispose() {} }; },
        onDidChangeWorkspaceFolders: (fn) => { folderListeners.push(fn); return { dispose() {} }; },
        onDidChangeConfiguration: (fn) => { configListeners.push(fn); return { dispose() {} }; },
      },
    });

    Module._load = function patchedLoad(request, parent, isMain) {
      return request === "vscode" ? vscodeMock : originalLoad.call(this, request, parent, isMain);
    };

    delete createRequire(import.meta.url).cache[path.join(rootDir, "dist", "extension.js")];
    const ext = createRequire(import.meta.url)(path.join(rootDir, "dist", "extension.js"));
    ext.activate({
      subscriptions,
      secrets: { get: async () => "mlk_queue_key_123456", store: async () => undefined, delete: async () => undefined, onDidChange: () => ({ dispose() {} }) },
    });
    await new Promise((r) => setTimeout(r, 30));

    const repoATestFile = path.join(repoA, "tests", "unit.test.ts");
    for (const fn of saveListeners) fn({ isUntitled: false, uri: { scheme: "file", fsPath: repoATestFile } });
    await new Promise((r) => setTimeout(r, 1600));
    assert.equal(observedRepoNames.length, 0, "Workspace checkOnSave override must not auto-send diffs");

    globalCheckOnSave = true;
    manualDelayMs = 1700;
    const manualRun = registeredCommands.get("mergelock.checkDiff")();
    await new Promise((r) => setTimeout(r, 80));
    fs.writeFileSync(repoATestFile, "export const v = 3;\n", "utf8");
    for (const fn of saveListeners) fn({ isUntitled: false, uri: { scheme: "file", fsPath: repoATestFile } });
    await manualRun;
    await waitForCondition(() => observedRepoNames.length === 2 && statusBarItem.text === "$(pass) MergeLock: Verified", 5000);
    assert.equal(observedRepoNames.length, 2, "Save during manual check must run queued follow-up check");
    assert.equal(statusBarItem.text, "$(pass) MergeLock: Verified");

    observedRepoNames.length = 0;
    for (const fn of saveListeners) fn({ isUntitled: false, uri: { scheme: "file", fsPath: repoATestFile } });
    await new Promise((r) => setTimeout(r, 100));
    globalCheckOnSave = false;
    workspaceCheckOnSave = false;
    for (const fn of configListeners) fn({ affectsConfiguration: (s) => s === "mergelock" });
    await new Promise((r) => setTimeout(r, 1600));
    assert.equal(observedRepoNames.length, 0, "Disabling checkOnSave during debounce must send 0 requests");

    globalCheckOnSave = true;
    for (const fn of saveListeners) fn({ isUntitled: false, uri: { scheme: "file", fsPath: repoATestFile } });
    await new Promise((r) => setTimeout(r, 100));
    activeFolders.splice(0, 1);
    for (const fn of folderListeners) fn({ added: [], removed: [] });
    await new Promise((r) => setTimeout(r, 1600));
    assert.equal(observedRepoNames.length, 0, "Removing saved repo during debounce must not send another repo's diff");
  } finally {
    for (const sub of subscriptions) if (sub && typeof sub.dispose === "function") sub.dispose();
    Module._load = originalLoad;
    await queueServer.close();
    fs.rmSync(repoA, { recursive: true, force: true });
    fs.rmSync(repoB, { recursive: true, force: true });
  }
});

test("Round 3 regressions: open-notification non-blocking release, external disk & linked-worktree freshness, branch-mode mutation, and cancel during slow Git capture", async () => {
  const mainRepo = fs.mkdtempSync(path.join(os.tmpdir(), `mergelock-r3main-${process.pid}-`));
  const worktreeDir = path.join(os.tmpdir(), `mergelock-r3wt-${process.pid}-${Date.now()}`);
  let serverVerdict = "FAIL";
  let serverDelayMs = 0;
  let serverRequests = 0;
  let onServerRequest = null;

  const mockServer = await startMockMcpServer(async (_req, res, rpc) => {
    serverRequests++;
    if (onServerRequest) onServerRequest();
    if (serverDelayMs > 0) { const wait = serverDelayMs; serverDelayMs = 0; await new Promise((r) => setTimeout(r, wait)); }
    const payload = makeEvalPayload(serverVerdict, {
      receipt_id: "rcpt_R3_01",
      findings: serverVerdict === "FAIL" ? [{ ruleId: "TEST_SKIP_ADDED", file: "tests/app.test.ts", line: 1, severity: "block", message: "Blocked test skip." }] : [],
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { structuredContent: payload } }));
  });

  const req = createRequire(import.meta.url);
  const Module = req("node:module");
  const childProcess = req("node:child_process");
  const originalLoad = Module._load;
  const originalExecFile = childProcess.execFile;
  const subscriptions = [];

  try {
    initGitRepo(mainRepo);
    fs.mkdirSync(path.join(mainRepo, "tests"), { recursive: true });
    fs.writeFileSync(path.join(mainRepo, "tests", "app.test.ts"), "export const base = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: mainRepo });
    execFileSync("git", ["commit", "-m", "base"], { cwd: mainRepo });

    execFileSync("git", ["worktree", "add", "-b", "feat/wt", worktreeDir, "main"], { cwd: mainRepo });
    const wtTestFile = path.join(worktreeDir, "tests", "app.test.ts");
    fs.writeFileSync(wtTestFile, "export const base = 2;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: worktreeDir });
    execFileSync("git", ["commit", "-m", "wt commit"], { cwd: worktreeDir });
    fs.writeFileSync(wtTestFile, "export const base = 3;\n", "utf8");

    let globalCheckOnSave = false;
    let captureDelayMs = 0;
    let enteredCaptureCount = 0;
    const activeFolders = [{ uri: { fsPath: worktreeDir }, name: "wt", index: 0 }];
    const registeredCommands = new Map();
    const saveListeners = [];
    const configListeners = [];
    const folderListeners = [];
    let statusBarItem = null;
    let quickPickCalls = 0;

    childProcess.execFile = function patchedExecFile(file, args, options, callback) {
      if (captureDelayMs > 0 && file === "git" && Array.isArray(args) && args[0] === "diff") {
        enteredCaptureCount++;
        const wait = captureDelayMs;
        setTimeout(() => { originalExecFile.call(childProcess, file, args, options, callback); }, wait);
        return {};
      }
      return originalExecFile.call(childProcess, file, args, options, callback);
    };

    const vscodeMock = createBaseVscodeMock({
      registeredCommands,
      onStatusBarCreated: (item) => { statusBarItem = item; },
      windowOverrides: {
        showWarningMessage: () => new Promise(() => {}),
        showQuickPick: async () => { quickPickCalls++; return undefined; },
        showInputBox: async () => "mlk_r3_key_12345678",
      },
      workspace: {
        get workspaceFolders() { return activeFolders; },
        getWorkspaceFolder: (uri) => activeFolders.find((f) => uri.fsPath.startsWith(f.uri.fsPath)),
        getConfiguration: () => ({
          get: (key, fallback) => (key === "baseRef" ? "main" : key === "checkOnSave" ? globalCheckOnSave : fallback),
          inspect: (key) => {
            if (key === "endpointUrl") return { key: "mergelock.endpointUrl", defaultValue: "https://mergelock.darkvectorcognition.ai/mcp", globalValue: mockServer.url };
            if (key === "checkOnSave") return { key: "mergelock.checkOnSave", defaultValue: false, globalValue: globalCheckOnSave };
            return undefined;
          },
        }),
        onDidSaveTextDocument: (fn) => { saveListeners.push(fn); return { dispose() {} }; },
        onDidChangeWorkspaceFolders: (fn) => { folderListeners.push(fn); return { dispose() {} }; },
        onDidChangeConfiguration: (fn) => { configListeners.push(fn); return { dispose() {} }; },
      },
    });

    Module._load = function patchedLoad(request, parent, isMain) {
      return request === "vscode" ? vscodeMock : originalLoad.call(this, request, parent, isMain);
    };

    delete req.cache[path.join(rootDir, "dist", "extension.js")];
    delete req.cache[path.join(rootDir, "out", "gitDiff.js")];
    const ext = req(path.join(rootDir, "dist", "extension.js"));
    ext.activate({
      subscriptions,
      secrets: { get: async () => "mlk_r3_key_12345678", store: async () => undefined, delete: async () => undefined, onDidChange: () => ({ dispose() {} }) },
    });
    await new Promise((r) => setTimeout(r, 30));

    serverVerdict = "FAIL";
    let checkDiffDeadlineTimer = null;
    try {
      await Promise.race([
        registeredCommands.get("mergelock.checkDiff")(),
        new Promise((_, reject) => { checkDiffDeadlineTimer = setTimeout(() => reject(new Error("checkDiff hung waiting on open notification")), 5000); }),
      ]);
    } finally {
      if (checkDiffDeadlineTimer) clearTimeout(checkDiffDeadlineTimer);
    }
    assert.equal(statusBarItem.text, "$(error) MergeLock: 1 Blocked");

    fs.writeFileSync(wtTestFile, "export const base = 4;\n", "utf8");
    for (const fn of saveListeners) fn({ isUntitled: false, uri: { scheme: "file", fsPath: wtTestFile } });
    assert.equal(statusBarItem.text, "$(history) MergeLock: Out of Date");

    serverVerdict = "PASS";
    globalCheckOnSave = true;
    const beforeAutoSave = serverRequests;
    for (const fn of saveListeners) fn({ isUntitled: false, uri: { scheme: "file", fsPath: wtTestFile } });
    await waitForCondition(() => serverRequests >= beforeAutoSave + 1 && statusBarItem.text === "$(pass) MergeLock: Verified", 5000);

    globalCheckOnSave = false;
    fs.writeFileSync(wtTestFile, "export const base = 500;\n", "utf8");
    await waitForCondition(() => statusBarItem.text === "$(history) MergeLock: Out of Date", 2500);
    await registeredCommands.get("mergelock.internal.statusBarAction")();
    assert.equal(quickPickCalls, 1, "Clicking stale status bar must offer re-check QuickPick");

    serverVerdict = "PASS";
    serverDelayMs = 150;
    onServerRequest = () => { onServerRequest = null; fs.writeFileSync(wtTestFile, "export const mutatedDuringBranchCheck = 999;\n", "utf8"); };
    await registeredCommands.get("mergelock.checkBranchDiff")();
    assert.equal(statusBarItem.text, "$(history) MergeLock: Out of Date", "Mutation during branch-mode check must mark result Out of Date");

    serverDelayMs = 0;
    captureDelayMs = 300;
    globalCheckOnSave = true;
    const beforeDisabledCapture = serverRequests;
    const capBefore1 = enteredCaptureCount;
    for (const fn of saveListeners) fn({ isUntitled: false, uri: { scheme: "file", fsPath: wtTestFile } });
    await waitForCondition(() => enteredCaptureCount > capBefore1, 5000);
    globalCheckOnSave = false;
    for (const fn of configListeners) fn({ affectsConfiguration: (s) => s === "mergelock" });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(serverRequests, beforeDisabledCapture, "Disabling checkOnSave during capture must send 0 requests");

    globalCheckOnSave = true;
    const beforeRemovedCapture = serverRequests;
    const capBefore2 = enteredCaptureCount;
    for (const fn of saveListeners) fn({ isUntitled: false, uri: { scheme: "file", fsPath: wtTestFile } });
    await waitForCondition(() => enteredCaptureCount > capBefore2, 5000);
    activeFolders.splice(0, 1);
    for (const fn of folderListeners) fn({ added: [], removed: [] });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(serverRequests, beforeRemovedCapture, "Removing workspace during capture must send 0 requests");
  } finally {
    for (const sub of subscriptions) if (sub && typeof sub.dispose === "function") sub.dispose();
    childProcess.execFile = originalExecFile;
    Module._load = originalLoad;
    await mockServer.close();
    fs.rmSync(worktreeDir, { recursive: true, force: true });
    fs.rmSync(mainRepo, { recursive: true, force: true });
  }
});

test("Automated public-release leak test and zero em/en dash audit across repo and in-memory unzipped .vsix", () => {
  assert.ok(fs.existsSync(vsixPath), `Expected packaged VSIX at ${vsixPath}`);

  const genericHomeRegex = /(?:^|[\s"'`(=])(?:\/users\/[a-z0-9._-]+\/|\/home\/[a-z0-9._-]+\/|[a-z]:\\users\\[a-z0-9._-]+\\)/i;
  const denyPaths = [];
  const denyTerms = [];

  if (optionalIpListPath) {
    assert.ok(fs.existsSync(optionalIpListPath), `Expected MERGELOCK_IP_LIST_PATH file at ${optionalIpListPath}`);
    const jsonFenceMatch = /```json\s*([\s\S]*?)```/.exec(fs.readFileSync(optionalIpListPath, "utf8"));
    assert.ok(jsonFenceMatch && jsonFenceMatch[1], "Failed to parse JSON fence from MERGELOCK_IP_LIST_PATH");
    const ipRules = JSON.parse(jsonFenceMatch[1]);
    assert.ok(ipRules && typeof ipRules === "object" && !Array.isArray(ipRules), "MERGELOCK_IP_LIST_PATH JSON config must be an object");
    if ("deny_paths" in ipRules && ipRules.deny_paths !== undefined) {
      assert.ok(Array.isArray(ipRules.deny_paths) && ipRules.deny_paths.every((e) => typeof e === "string" && e.trim().length > 0), "deny_paths must be an array of non-empty strings");
      denyPaths.push(...ipRules.deny_paths);
    }
    if ("deny_terms" in ipRules && ipRules.deny_terms !== undefined) {
      assert.ok(Array.isArray(ipRules.deny_terms) && ipRules.deny_terms.every((e) => typeof e === "string" && e.trim().length > 0), "deny_terms must be an array of non-empty strings");
      denyTerms.push(...ipRules.deny_terms);
    }
  }

  const entries = readZipEntriesInMemory(fs.readFileSync(vsixPath));
  for (const reqName of ["[Content_Types].xml", "extension.vsixmanifest", "extension/package.json", "extension/README.md", "extension/LICENSE", "extension/images/icon.png", "extension/dist/extension.js"]) {
    assert.ok(entries.has(reqName), `VSIX missing required OPC entry: ${reqName}`);
  }
  assert.ok(entries.get("[Content_Types].xml").toString("utf8").includes('Extension="vsixmanifest"'), "[Content_Types].xml must use standard OPC extension attributes without leading dots");
  assert.ok(entries.get("extension.vsixmanifest").toString("utf8").includes('Id="mergelock" Version="1.0.0" Publisher="dark-vector-cognition"'), "extension.vsixmanifest must carry exact identity metadata");

  const assertCleanSurface = (label, relPath, text, isText = true) => {
    const lowerPath = relPath.toLowerCase();
    const lowerText = text.toLowerCase();
    for (const fp of denyPaths) {
      assert.equal(lowerPath.includes(fp.toLowerCase()), false, `${label} path '${relPath}' matched '${fp}'`);
      assert.equal(lowerText.includes(fp.toLowerCase()), false, `${label} '${relPath}' matched '${fp}'`);
    }
    for (const ft of denyTerms) {
      assert.equal(lowerText.includes(ft.toLowerCase()), false, `${label} '${relPath}' matched '${ft}'`);
    }
    if (isText) {
      assert.equal(genericHomeRegex.test(text), false, `${label} '${relPath}' contains personal home path`);
      assert.equal(text.includes(EM_DASH), false, `${label} '${relPath}' contains em dash`);
      assert.equal(text.includes(EN_DASH), false, `${label} '${relPath}' contains en dash`);
    }
  };

  for (const [entryName, data] of entries.entries()) {
    assertCleanSurface("VSIX", entryName, data.toString("utf8"), !entryName.endsWith(".png"));
  }

  function walkRepo(dir) {
    const out = [];
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (d.name === "node_modules" || d.name === ".git") continue;
      const full = path.join(dir, d.name);
      if (d.isDirectory()) out.push(...walkRepo(full));
      else out.push(full);
    }
    return out;
  }

  for (const filePath of walkRepo(rootDir)) {
    const rel = path.relative(rootDir, filePath).replace(/\\/g, "/");
    if (rel.endsWith(".vsix") || rel.endsWith(".png")) continue;
    assertCleanSurface("Repo", rel, fs.readFileSync(filePath, "utf8"), true);
  }
});

test("Round 4 regressions: Cargo.lock & assume-unchanged freshness, stale diagnostics clearing, multi-root save queue, relative save path, SecretStorage failure recovery, and submodule/backslash gitDiff", async () => {
  const parentWithTestsSegment = fs.mkdtempSync(path.join(os.tmpdir(), `mergelock-r4-${process.pid}-`));
  const nestedTestsDir = path.join(parentWithTestsSegment, "tests");
  const repoA = path.join(nestedTestsDir, "product-a");
  const repoB = path.join(nestedTestsDir, "product-b");
  const subRepo = path.join(parentWithTestsSegment, "sub-origin");
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  fs.mkdirSync(subRepo, { recursive: true });

  const evaluatedRepos = [];
  let serverVerdict = "PASS";
  let serverDelayMs = 0;

  const mockServer = await startMockMcpServer(async (_req, res, rpc) => {
    const repoArg = rpc?.params?.arguments?.repo_name ?? "unknown";
    evaluatedRepos.push(repoArg);
    if (serverDelayMs > 0) {
      await new Promise((r) => setTimeout(r, serverDelayMs));
    }
    const payload = makeEvalPayload(serverVerdict, {
      used: 2,
      receipt_id: "rcpt_R4_01",
      findings:
        serverVerdict === "FAIL"
          ? [{ ruleId: "TEST_SKIP_ADDED", file: "tests/unit.test.ts", line: 1, severity: "block", message: "Blocked test skip." }]
          : [],
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { structuredContent: payload } }));
  });

  const req = createRequire(import.meta.url);
  const Module = req("node:module");
  const originalLoad = Module._load;
  const subscriptions = [];

  try {
    initGitRepo(subRepo);
    fs.writeFileSync(path.join(subRepo, "lib.ts"), "export const s = 1;\n", "utf8");
    execFileSync("git", ["add", "lib.ts"], { cwd: subRepo });
    execFileSync("git", ["commit", "-m", "sub v1"], { cwd: subRepo });
    const subSha1 = execFileSync("git", ["rev-parse", "HEAD"], { cwd: subRepo, encoding: "utf8" }).trim();
    fs.writeFileSync(path.join(subRepo, "lib.ts"), "export const s = 2;\n", "utf8");
    execFileSync("git", ["commit", "-am", "sub v2"], { cwd: subRepo });
    const subSha2 = execFileSync("git", ["rev-parse", "HEAD"], { cwd: subRepo, encoding: "utf8" }).trim();

    initGitRepo(repoA, "https://github.com/acme/product-a.git");
    execFileSync("git", ["config", "diff.ignoreSubmodules", "all"], { cwd: repoA });
    fs.mkdirSync(path.join(repoA, "src"), { recursive: true });
    fs.mkdirSync(path.join(repoA, "tests"), { recursive: true });
    fs.writeFileSync(path.join(repoA, "src", "app.ts"), "export const app = 1;\n", "utf8");
    fs.writeFileSync(path.join(repoA, "tests", "unit.test.ts"), "export const t = 1;\n", "utf8");
    fs.writeFileSync(path.join(repoA, "Cargo.lock"), "version = 3\n", "utf8");
    execFileSync("git", ["update-index", "--add", "--cacheinfo", `160000,${subSha1},vendor/sub`], { cwd: repoA });
    execFileSync("git", ["add", "src/app.ts", "tests/unit.test.ts", "Cargo.lock"], { cwd: repoA });
    execFileSync("git", ["commit", "-m", "init a"], { cwd: repoA });
    execFileSync("git", ["update-index", "--cacheinfo", `160000,${subSha2},vendor/sub`], { cwd: repoA });

    const subDiff = await captureWorkingTreeDiff(repoA);
    assert.ok(subDiff.diff.includes("Subproject commit"));

    if (process.platform !== "win32") {
      const backslashFile = path.join(repoA, "odd\\name.txt");
      fs.writeFileSync(backslashFile, "hello\n", "utf8");
      const bsCapture = await captureWorkingTreeDiff(repoA);
      assert.equal(bsCapture.truncated, true);
      fs.unlinkSync(backslashFile);
    }

    initGitRepo(repoB, "https://github.com/acme/product-b.git");
    fs.mkdirSync(path.join(repoB, "tests"), { recursive: true });
    fs.writeFileSync(path.join(repoB, "tests", "b.test.ts"), "export const b = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoB });
    execFileSync("git", ["commit", "-m", "init b"], { cwd: repoB });
    fs.writeFileSync(path.join(repoB, "tests", "b.test.ts"), "export const b = 2;\n", "utf8");

    execFileSync("git", ["branch", "base-v1"], { cwd: repoA });
    execFileSync("git", ["commit", "-m", "bump sub pointer"], { cwd: repoA });
    fs.writeFileSync(path.join(repoA, "tests", "unit.test.ts"), "export const t = 2;\n", "utf8");

    const registeredCommands = new Map();
    const saveListeners = [];
    const diagEntries = new Map();
    const errorMessages = [];
    let statusBarItem = null;
    let webviewHtml = "";
    let globalCheckOnSave = false;
    let storedKey = "mlk_r4_valid_key_123456";
    let rejectSecretOps = false;
    const activeFolders = [
      { name: "product-a", index: 0, uri: { scheme: "file", fsPath: repoA } },
      { name: "product-b", index: 1, uri: { scheme: "file", fsPath: repoB } },
    ];

    const vscodeMock = createBaseVscodeMock({
      registeredCommands,
      diagnosticEntries: diagEntries,
      onStatusBarCreated: (item) => { statusBarItem = item; },
      onPanelCreated: (panel) => { Object.defineProperty(panel.webview, "html", { get: () => webviewHtml, set: (v) => { webviewHtml = v; } }); },
      windowOverrides: {
        activeTextEditor: { document: { uri: { scheme: "file", fsPath: path.join(repoA, "tests", "unit.test.ts") } } },
        showErrorMessage: async (msg) => { errorMessages.push(msg); return undefined; },
        showInputBox: async () => "mlk_r4_new_key_99999999",
      },
      workspace: {
        get workspaceFolders() { return activeFolders; },
        getWorkspaceFolder: (uri) => activeFolders.find((f) => uri.fsPath === f.uri.fsPath || uri.fsPath.startsWith(`${f.uri.fsPath}${path.sep}`)),
        getConfiguration: () => ({
          get: (k, fb) => (k === "endpointUrl" ? mockServer.url : k === "baseRef" ? "base-v1" : k === "checkOnSave" ? globalCheckOnSave : fb),
          inspect: (k) => (k === "endpointUrl" ? { globalValue: mockServer.url } : k === "checkOnSave" ? { globalValue: globalCheckOnSave, defaultValue: false } : undefined),
        }),
        onDidSaveTextDocument: (fn) => { saveListeners.push(fn); return { dispose() {} }; },
        onDidChangeWorkspaceFolders: () => ({ dispose() {} }),
        onDidChangeConfiguration: () => ({ dispose() {} }),
      },
    });

    Module._load = function patchedLoad(request, parent, isMain) {
      return request === "vscode" ? vscodeMock : originalLoad.call(this, request, parent, isMain);
    };

    delete req.cache[path.join(rootDir, "dist", "extension.js")];
    const ext = req(path.join(rootDir, "dist", "extension.js"));
    ext.activate({
      subscriptions,
      secrets: {
        get: async () => storedKey,
        store: async (_k, v) => { if (rejectSecretOps) throw new Error("Keychain locked"); storedKey = v; },
        delete: async () => { if (rejectSecretOps) throw new Error("Keychain locked"); storedKey = null; },
        onDidChange: () => ({ dispose() {} }),
      },
    });
    await new Promise((r) => setTimeout(r, 30));

    serverVerdict = "FAIL";
    await registeredCommands.get("mergelock.checkDiff")();
    assert.equal(diagEntries.size, 1, "Fresh FAIL check must publish diagnostics");
    fs.writeFileSync(path.join(repoA, "Cargo.lock"), "version = 4\n", "utf8");
    await waitForCondition(() => statusBarItem.text === "$(history) MergeLock: Out of Date", 2500);
    assert.equal(diagEntries.size, 0, "External Cargo.lock edit must mark stale AND clear stale Problems diagnostics");

    serverVerdict = "PASS";
    await registeredCommands.get("mergelock.checkBranchDiff")();
    assert.equal(statusBarItem.text, "$(pass) MergeLock: Verified");
    await registeredCommands.get("mergelock.showCertificate")();
    fs.writeFileSync(path.join(repoA, "Cargo.lock"), "version = 5\n", "utf8");
    await waitForCondition(() => statusBarItem.text === "$(history) MergeLock: Out of Date", 2500);
    assert.ok(webviewHtml.includes("MergeLock: Check Branch Diff Against Base"), "Stale branch certificate banner must name Check Branch Diff Against Base");

    execFileSync("git", ["checkout", "--", "Cargo.lock"], { cwd: repoA });
    execFileSync("git", ["update-index", "--assume-unchanged", "src/app.ts"], { cwd: repoA });
    fs.writeFileSync(path.join(repoA, "src", "app.ts"), "export const app = 99;\n", "utf8");
    await registeredCommands.get("mergelock.checkDiff")();
    assert.equal(statusBarItem.text, "$(pass) MergeLock: Verified");
    execFileSync("git", ["update-index", "--no-assume-unchanged", "src/app.ts"], { cwd: repoA });
    await waitForCondition(() => statusBarItem.text === "$(history) MergeLock: Out of Date", 2500);

    rejectSecretOps = true;
    await registeredCommands.get("mergelock.clearApiKey")();
    assert.ok(errorMessages.some((m) => m.includes("SecretStorage")));
    assert.equal(statusBarItem.text, "$(shield) MergeLock: Ready", "Failed delete must keep Ready state when key remains stored");
    rejectSecretOps = false;

    evaluatedRepos.length = 0;
    globalCheckOnSave = true;
    serverDelayMs = 120;
    for (const fn of saveListeners) fn({ isUntitled: false, uri: { scheme: "file", fsPath: path.join(repoA, "src", "app.ts") } });
    await new Promise((r) => setTimeout(r, 1700));
    assert.equal(evaluatedRepos.length, 0, "Parent directory named 'tests' above repo root must not trigger checkOnSave");

    for (const fn of saveListeners) fn({ isUntitled: false, uri: { scheme: "file", fsPath: path.join(repoA, "tests", "unit.test.ts") } });
    await new Promise((r) => setTimeout(r, 80));
    for (const fn of saveListeners) fn({ isUntitled: false, uri: { scheme: "file", fsPath: path.join(repoB, "tests", "b.test.ts") } });
    await waitForCondition(() => evaluatedRepos.includes("acme/product-a") && evaluatedRepos.includes("acme/product-b"), 6000);
    assert.equal(evaluatedRepos.length, 2, "Saves in both repoA and repoB within debounce window must dispatch both");
  } finally {
    for (const sub of subscriptions) if (sub && typeof sub.dispose === "function") sub.dispose();
    Module._load = originalLoad;
    await mockServer.close();
    fs.rmSync(parentWithTestsSegment, { recursive: true, force: true });
  }
});
