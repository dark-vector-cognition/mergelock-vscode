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
import { assertZipEntryParity, buildZipBuffer, readZipEntriesInMemory } from "../scripts/zip-utils.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const pkgMeta = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
const vsixPath = path.join(rootDir, `mergelock-vscode-${pkgMeta.version}.vsix`);
const optionalIpListPath = process.env.MERGELOCK_IP_LIST_PATH ?? null;
const EM_DASH = String.fromCharCode(0x2014);
const EN_DASH = String.fromCharCode(0x2013);
const nodeReq = createRequire(import.meta.url);

async function waitForCondition(predicate, timeoutMs = 5000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  assert.ok(predicate(), `Condition not met within ${timeoutMs}ms`);
}

function initGitRepo(dir, remote, files = {}) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "MergeLock Test"], { cwd: dir });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: dir });
  if (remote) execFileSync("git", ["remote", "add", "origin", remote], { cwd: dir });
  const keys = Object.keys(files);
  if (keys.length > 0) {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf8");
    }
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
  }
}

function makeEvalPayload(verdict = "PASS", overrides = {}) {
  const findings = overrides.findings ?? [];
  return {
    quota_exceeded: false, evaluated: true, consumes_quota: true, docs_only: false, oversized: false,
    verdict, plan: "pro", quota_window: "monthly", used: 1, monthly_limit: 1000, changed_files: 1,
    duration_ms: 3, finding_count: findings.length, findings, receipt_id: "rcpt_MOCK_01",
    attestation_locked: true, receipt: null, ...overrides,
  };
}

function makeEvalResult(verdict = "PASS", overrides = {}) {
  return {
    verdict, evaluated: verdict !== "HELD", quotaExceeded: verdict === "HELD", consumesQuota: verdict === "PASS",
    docsOnly: false, oversized: false, plan: "starter", quotaWindow: "monthly", used: 1, monthlyLimit: 25,
    repoLimit: 1, changedFiles: 1, durationMs: 4, findingCount: 0, findings: [], reason: null, summary: null,
    upgradeUrl: null, receiptId: null, vaultUrl: null, attestationLocked: false, receipt: null,
    checkedAt: "2026-12-01T12:00:00.000Z", ...overrides,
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
      const port = server.address().port;
      resolve({ url: `http://127.0.0.1:${port}/mcp`, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

function sendRpcResult(res, id, payload) {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload } }));
}

function mountExtensionRig(opts) {
  const Module = nodeReq("node:module");
  const originalLoad = Module._load;
  const commands = new Map();
  const diagnostics = new Map();
  const saveListeners = [];
  const folderListeners = [];
  const configListeners = [];
  const activeEditorListeners = [];
  const secretListeners = [];
  const errorMessages = [];
  const subscriptions = [];
  const secretMap = new Map(opts.initialKey ? [["mergelock.apiKey", opts.initialKey]] : []);
  const folders = opts.folders.map((f, idx) => (typeof f === "string" ? { uri: { scheme: "file", fsPath: f }, name: `f${idx}`, index: idx } : f));
  const state = {
    statusBar: null,
    panel: null,
    baseRef: opts.baseRef ?? "origin/HEAD",
    globalCheckOnSave: opts.globalCheckOnSave,
    workspaceCheckOnSave: opts.workspaceCheckOnSave,
    workspaceEndpoint: opts.workspaceEndpoint,
    injectPlaintextApiKey: false,
    rejectSecretOps: false,
    inputBoxValue: opts.inputBoxValue ?? "mlk_default_input_key_12345",
  };

  const vscodeMock = {
    Uri: {
      file: (fsPath) => ({ scheme: "file", fsPath, toString: () => `file://${fsPath}` }),
      parse: (val) => ({ scheme: "https", fsPath: val, toString: () => val }),
    },
    Position: class { constructor(line, character) { this.line = line; this.character = character; } },
    Range: class { constructor(start, end) { this.start = start; this.end = end; } },
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    Diagnostic: class { constructor(range, message, severity) { this.range = range; this.message = message; this.severity = severity; } },
    StatusBarAlignment: { Left: 1, Right: 2 },
    ThemeColor: class { constructor(id) { this.id = id; } },
    ViewColumn: { Beside: -2, One: 1 },
    workspace: {
      get workspaceFolders() { return folders; },
      getWorkspaceFolder: (uri) => folders.find((f) => uri.fsPath === f.uri.fsPath || uri.fsPath.startsWith(`${f.uri.fsPath}${path.sep}`)),
      getConfiguration: () => {
        const cfg = {
          get: (k, fb) => {
            if (k === "endpointUrl") return opts.endpointUrl;
            if (k === "baseRef") return state.baseRef;
            if (k === "checkOnSave") return state.globalCheckOnSave ?? state.workspaceCheckOnSave ?? fb;
            return fb;
          },
          inspect: (k) => {
            if (k === "endpointUrl") return { key: "mergelock.endpointUrl", defaultValue: "https://mergelock.darkvectorcognition.ai/mcp", globalValue: opts.endpointUrl, workspaceValue: state.workspaceEndpoint };
            if (k === "checkOnSave") return { key: "mergelock.checkOnSave", defaultValue: false, globalValue: state.globalCheckOnSave, workspaceValue: state.workspaceCheckOnSave };
            return undefined;
          },
        };
        if (state.injectPlaintextApiKey) cfg.apiKey = "mlk_plaintext_forbidden_in_settings";
        return cfg;
      },
      onDidSaveTextDocument: (fn) => { saveListeners.push(fn); return { dispose() {} }; },
      onDidChangeWorkspaceFolders: (fn) => { folderListeners.push(fn); return { dispose() {} }; },
      onDidChangeConfiguration: (fn) => { configListeners.push(fn); return { dispose() {} }; },
    },
    window: {
      activeTextEditor: opts.activeFile ? { document: { uri: { scheme: "file", fsPath: opts.activeFile } } } : undefined,
      onDidChangeActiveTextEditor: (fn) => { activeEditorListeners.push(fn); return { dispose() {} }; },
      createOutputChannel: () => ({ append() {}, appendLine() {}, clear() {}, show() {}, dispose() {} }),
      createStatusBarItem: () => {
        const item = { text: "", tooltip: "", color: undefined, backgroundColor: undefined, visible: false, show() { this.visible = true; }, hide() { this.visible = false; }, dispose() {} };
        state.statusBar = item;
        return item;
      },
      createWebviewPanel: (viewType, title, _col, options) => {
        const panel = { viewType, title, options, webview: { html: "" }, reveal() {}, onDidDispose: () => ({ dispose() {} }), dispose() { state.panel = null; } };
        state.panel = panel;
        if (opts.onPanelCreated) opts.onPanelCreated(panel);
        return panel;
      },
      showInformationMessage: async () => undefined,
      showWarningMessage: opts.showWarningMessage ?? (async () => undefined),
      showErrorMessage: async (msg) => { errorMessages.push(msg); return undefined; },
      showQuickPick: opts.showQuickPick ?? (async () => undefined),
      showInputBox: async () => state.inputBoxValue,
    },
    languages: {
      createDiagnosticCollection: () => ({
        set: (uri, diags) => diagnostics.set(uri.fsPath, diags),
        delete: (uri) => diagnostics.delete(uri.fsPath),
        clear: () => diagnostics.clear(),
        dispose: () => {},
      }),
    },
    commands: {
      registerCommand: (id, fn) => { commands.set(id, fn); return { dispose() {} }; },
      executeCommand: async () => undefined,
    },
    env: { appName: opts.appName ?? "VS Code", openExternal: async () => true },
  };

  Module._load = (request, parent, isMain) => (request === "vscode" ? vscodeMock : originalLoad.call(Module, request, parent, isMain));
  delete nodeReq.cache[path.join(rootDir, "dist", "extension.js")];
  const ext = nodeReq(path.join(rootDir, "dist", "extension.js"));
  ext.activate({
    subscriptions,
    secrets: {
      get: async (k) => secretMap.get(k),
      store: async (k, v) => {
        if (state.rejectSecretOps) throw new Error("Keychain locked");
        secretMap.set(k, v);
        for (const fn of secretListeners) fn({ key: k });
      },
      delete: async (k) => {
        if (state.rejectSecretOps) throw new Error("Keychain locked");
        secretMap.delete(k);
        for (const fn of secretListeners) fn({ key: k });
      },
      onDidChange: (fn) => { secretListeners.push(fn); return { dispose() {} }; },
    },
  });

  return {
    vscodeMock, state, folders, commands, diagnostics, secretMap, errorMessages,
    fireSave: (fsPath) => { for (const fn of saveListeners) fn({ isUntitled: false, uri: { scheme: "file", fsPath } }); },
    fireFolders: () => { for (const fn of folderListeners) fn({ added: [], removed: [] }); },
    fireConfig: () => { for (const fn of configListeners) fn({ affectsConfiguration: (s) => s === "mergelock" }); },
    fireActiveEditor: (fsPath) => {
      vscodeMock.window.activeTextEditor = fsPath ? { document: { uri: { scheme: "file", fsPath } } } : undefined;
      for (const fn of activeEditorListeners) fn(vscodeMock.window.activeTextEditor);
    },
    fireSecretChange: () => { for (const fn of secretListeners) fn({ key: "mergelock.apiKey" }); },
    dispose: () => {
      for (const sub of subscriptions) if (sub && typeof sub.dispose === "function") sub.dispose();
      Module._load = originalLoad;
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
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc?.id ?? null, error: { code: -32001, message: "Unauthorized" } }));
      return;
    }
    if (mode === "429") {
      res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "12" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc?.id ?? null, error: { code: -32005, message: "Rate limit exceeded" } }));
      return;
    }
    if (rpc?.params?.name === MCP_TOOL_VERIFY_RECEIPT) {
      sendRpcResult(res, rpc.id, { valid: true, schema: "mergelock-receipt.v2", source: "mcp", key_id: "mlk_38d2d1bfc065d68d", receipt_id: "rcpt_01JTEST999", receipt_sha256: "0123456789abcdef", reason: null });
      return;
    }
    assert.equal(rpc?.params?.name, MCP_TOOL_VERIFY_DIFF);
    if (mode === "HELD") {
      sendRpcResult(res, rpc.id, {
        quota_exceeded: true, evaluated: false, reason: "monthly_quota_exceeded", plan: "starter", used: 250, monthly_limit: 250, repo_limit: 3,
        upgrade_url: "https://mergelock.darkvectorcognition.ai/v1/checkout?inst=inst_01&plan=workspace",
        summary: "250/250 starter monthly validations used.", hold_receipt: makeSampleReceipt("HELD", "rcpt_HOLD_001"),
      });
      return;
    }
    if (mode === "FAIL") {
      sendRpcResult(res, rpc.id, makeEvalPayload("FAIL", {
        plan: "starter", used: 4, monthly_limit: 25, duration_ms: 9, finding_count: 2,
        findings: [
          { ruleId: "TEST_SKIP_ADDED", file: "tests/auth.test.ts", line: 14, severity: "block", side: "head", message: "Skipped test weakens coverage." },
          { ruleId: "RLS_PERMISSIVE_POLICY", file: "migrations/002_rls.sql", line: 8, severity: "warn", side: "head", message: "Review USING (true)." },
        ],
        receipt: makeSampleReceipt("FAIL", "rcpt_FAIL_002"),
      }));
      return;
    }
    sendRpcResult(res, rpc.id, makeEvalPayload("PASS", { plan: "starter", used: 3, monthly_limit: 25, duration_ms: 6, receipt: makeSampleReceipt("PASS", "rcpt_PASS_003") }));
  });

  try {
    const passRes = await evaluateDiff({ endpointUrl: mock.url, apiKey: "Bearer mlk_live_validkey12345", diff: SAMPLE_DIFF, repoName: "acme/service", headSha: "a1b2c3d4" });
    assert.equal(passRes.verdict, "PASS");
    assert.equal(passRes.findings.length, 0);
    assert.equal(passRes.receipt?.receipt_id, "rcpt_PASS_003");
    assert.equal(observedCalls[0].headers["authorization"], "Bearer mlk_live_validkey12345");
    assert.equal(observedCalls[0].headers["mcp-protocol-version"], MCP_PROTOCOL_VERSION);
    assert.equal(observedCalls[0].rpc.jsonrpc, "2.0");
    assert.equal(observedCalls[0].rpc.method, "tools/call");

    mode = "FAIL";
    const failRes = await evaluateDiff({ endpointUrl: mock.url, apiKey: "mlk_live_validkey12345", diff: SAMPLE_DIFF });
    assert.equal(failRes.verdict, "FAIL");
    assert.equal(failRes.findings.length, 2);
    assert.equal(failRes.findings[0].ruleId, "TEST_SKIP_ADDED");
    assert.equal(failRes.findings[0].file, "tests/auth.test.ts");
    assert.equal(failRes.findings[0].line, 14);
    assert.equal(failRes.findings[0].severity, "block");
    assert.equal(failRes.findings[1].severity, "warn");
    assert.equal(failRes.receipt?.receipt_id, "rcpt_FAIL_002");

    mode = "HELD";
    const heldRes = await evaluateDiff({ endpointUrl: mock.url, apiKey: "mlk_live_validkey12345", diff: SAMPLE_DIFF });
    assert.equal(heldRes.verdict, "HELD");
    assert.equal(heldRes.evaluated, false);
    assert.equal(heldRes.quotaExceeded, true);
    assert.equal(heldRes.findings.length, 0);
    assert.equal(heldRes.receipt?.verdict, "HELD");
    assert.equal(heldRes.upgradeUrl, "https://mergelock.darkvectorcognition.ai/v1/checkout?inst=inst_01&plan=workspace");

    mode = "401";
    await assert.rejects(() => evaluateDiff({ endpointUrl: mock.url, apiKey: "mlk_revoked_key_12345", diff: SAMPLE_DIFF }), (err) => err instanceof MergeLockClientError && err.code === "AUTH_ERROR" && err.httpStatus === 401);

    mode = "429";
    await assert.rejects(() => evaluateDiff({ endpointUrl: mock.url, apiKey: "mlk_live_validkey12345", diff: SAMPLE_DIFF }), (err) => err instanceof MergeLockClientError && err.code === "RATE_LIMITED" && err.retryAfterSec === 12);

    mode = "PASS";
    const verifyRes = await verifyReceiptRemote({ endpointUrl: mock.url, receipt: passRes.receipt });
    assert.equal(verifyRes.valid, true);
    assert.equal(verifyRes.receiptId, "rcpt_01JTEST999");
  } finally {
    await mock.close();
  }
});

test("client.ts: strict settings and API key validation", () => {
  const valid = validateSettings({ endpointUrl: "https://mergelock.darkvectorcognition.ai/mcp", baseRef: "origin/main", checkOnSave: false });
  assert.equal(valid.baseRef, "origin/main");
  assert.equal(valid.checkOnSave, false);
  assert.throws(() => validateSettings({ checkOnSave: true, typoFlag: false }), (err) => err instanceof MergeLockClientError && err.code === "INVALID_CONFIG");
  assert.throws(() => validateSettings({ apiKey: "mlk_secret_12345678" }), (err) => err instanceof MergeLockClientError && err.code === "INVALID_CONFIG" && err.message.includes("OS Keychain"));
  assert.throws(() => validateSettings({ endpointUrl: "http://example.com/mcp" }), (err) => err instanceof MergeLockClientError && err.code === "INVALID_CONFIG");
  assert.throws(() => validateSettings({ endpointUrl: "https://user:pass@mergelock.darkvectorcognition.ai/mcp" }), (err) => err instanceof MergeLockClientError && err.code === "INVALID_CONFIG");
  assert.throws(() => normalizeApiKey("sk_live_wrong_prefix"));
  assert.throws(() => normalizeApiKey("mlo_unsupported_prefix_12345"));
  assert.throws(() => normalizeApiKey("mlk_bad\r\nHeader: injected"));
  assert.equal(normalizeApiKey("  Bearer mlk_good_key_987654  "), "mlk_good_key_987654");
});

test("gitDiff.ts: safe argument validation, unborn HEAD fallback, branch diff, remote credential stripping, and 256KB cap", async () => {
  for (const hostileRef of ["--output=/tmp/pwn", "-u", "origin/main; rm -rf /", "origin/$(whoami)", "HEAD..origin/main", "refs/heads/foo.lock", "", "   "]) {
    assert.throws(() => validateBaseRef(hostileRef), (err) => err instanceof GitDiffError && err.code === "INVALID_REF");
  }
  assert.equal(validateBaseRef("origin/HEAD"), "origin/HEAD");
  assert.equal(validateBaseRef("release/v1.2.0"), "release/v1.2.0");
  assert.equal(parseRepoSlugFromRemote("https://token_user:ghp_SuperSecret@github.com/acme-corp/payments-api.git", "fallback"), "acme-corp/payments-api");
  assert.equal(parseRepoSlugFromRemote("git@github.com:dark-vector-cognition/mergelock-vscode.git", "fallback"), "dark-vector-cognition/mergelock-vscode");
  assert.equal(isAutoCheckEligiblePath("/repo/tests/billing.test.ts"), true);
  assert.equal(isAutoCheckEligiblePath("/repo/.github/workflows/ci.yml"), true);
  assert.equal(isAutoCheckEligiblePath("/repo/supabase/migrations/20261127_init.sql"), true);
  assert.equal(isAutoCheckEligiblePath("/repo/.mergelock.json"), true);
  assert.equal(isAutoCheckEligiblePath("/repo/README.md"), false);
  assert.equal(isAutoCheckEligiblePath("/repo/src/components/Button.tsx"), false);

  const fileBlockA = ["diff --git a/tests/a.test.ts b/tests/a.test.ts", "index 1111111..2222222 100644", "--- a/tests/a.test.ts", "+++ b/tests/a.test.ts", "@@ -1,1 +1,2 @@", " const x = 1;", "+const y = 2;"].join("\n");
  const fileBlockB = ["diff --git a/tests/b.test.ts b/tests/b.test.ts", "index 3333333..4444444 100644", "--- a/tests/b.test.ts", "+++ b/tests/b.test.ts", "@@ -1,1 +1,5 @@", `+const pad = "${"🚀".repeat(20_000)}";\n`.repeat(5)].join("\n");
  const combinedBuf = Buffer.from(`${fileBlockA}\n${fileBlockB}`, "utf8");
  assert.ok(combinedBuf.byteLength > MAX_DIFF_BYTES);
  const capped = capDiffBuffer(combinedBuf, MAX_DIFF_BYTES);
  assert.equal(capped.truncated, true);
  assert.ok(capped.byteLength <= MAX_DIFF_BYTES);
  assert.equal(capped.diff.includes("\uFFFD"), false);
  assert.ok(capped.diff.includes("diff --git a/tests/a.test.ts b/tests/a.test.ts"));
  assert.equal(capped.diff.includes("diff --git a/tests/b.test.ts"), false);

  const tempRepo = fs.mkdtempSync(path.join(os.tmpdir(), `mergelock-git-${process.pid}-`));
  try {
    initGitRepo(tempRepo, "https://oauth2:secret_tok@github.com/acme/demo-repo.git");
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

    execFileSync("git", ["add", "alpha.test.ts"], { cwd: tempRepo });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: tempRepo });
    execFileSync("git", ["checkout", "-b", "feat/branch-check"], { cwd: tempRepo });
    fs.writeFileSync(testFile, "export const a = 3;\n", "utf8");
    execFileSync("git", ["commit", "-am", "update a"], { cwd: tempRepo });

    const branchCapture = await captureBranchDiff(tempRepo, "main");
    assert.ok(branchCapture.headSha && branchCapture.headSha.length >= 7);
    assert.ok(branchCapture.diff.includes("-export const a = 2;"));
    assert.ok(branchCapture.diff.includes("+export const a = 3;"));

    fs.writeFileSync(path.join(tempRepo, "untracked.test.ts"), "export const addedUntracked = 42;\n", "utf8");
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
  const html = renderCertificateHtml({
    result: makeEvalResult("HELD", {
      used: 25, monthlyLimit: 25, reason: "monthly_quota_exceeded",
      summary: `Quota reached ${EM_DASH} <script>alert("xss")</script> ${EN_DASH} upgrade required.`,
      upgradeUrl: "javascript:alert(1)", receipt,
    }),
    scopeLabel: 'Branch vs "><img src=x onerror=alert(1)>',
    repoName: "evil/<script>steal()</script>",
    truncatedLocalDiff: true,
  });
  assert.ok(html.includes("content=\"default-src 'none'; style-src 'unsafe-inline';\""));
  assert.ok(html.includes("#07080a") && html.includes("#eceef2"));
  assert.ok(html.includes("0 LLMs · 0 raw diffs stored"));
  assert.ok(html.includes("Upgrade to Workspace ($15/mo)"));
  assert.equal(html.includes("<script>"), false);
  assert.equal(html.includes("<img src=x"), false);
  assert.equal(html.includes("javascript:alert"), false);
  assert.ok(html.includes("https://mergelock.darkvectorcognition.ai/feedback?rcpt=rcpt_XSS_99"));
  assert.equal(buildFeedbackUrl("rcpt_123"), "https://mergelock.darkvectorcognition.ai/feedback?rcpt=rcpt_123");
  assert.equal(html.includes(EM_DASH), false);
  assert.equal(html.includes(EN_DASH), false);

  const starterPassHtml = renderCertificateHtml({
    result: makeEvalResult("PASS", {
      plan: "free", quotaWindow: "lifetime", used: 3, monthlyLimit: 25, receiptId: "rcpt_STARTER_007",
      vaultUrl: "https://mergelock.darkvectorcognition.ai/v/rcpt_STARTER_007", attestationLocked: true,
    }),
    scopeLabel: "Uncommitted & Staged", repoName: "acme/app",
  });
  assert.ok(starterPassHtml.includes("FREE · 3/25 lifetime"));
  assert.ok(starterPassHtml.includes("Deterministic integrity check passed (0 findings)."));
  assert.ok(starterPassHtml.includes("Audit Vault Attestation Seal"));
  assert.ok(starterPassHtml.includes("Unlock Audit Vault ($99/mo)"));
  assert.ok(starterPassHtml.includes("rcpt_STARTER_007"));

  const proHeldHtml = renderCertificateHtml({
    result: makeEvalResult("HELD", { plan: "pro", used: 1000, monthlyLimit: 1000, receiptId: "rcpt_PRO_HOLD_001", attestationLocked: true }),
    scopeLabel: "Branch vs origin/main", repoName: "acme/app",
  });
  assert.ok(proHeldHtml.includes("PRO · 1000/1000 monthly") && proHeldHtml.includes("Upgrade to Audit Vault ($99/mo)"));

  const teamHeldHtml = renderCertificateHtml({
    result: makeEvalResult("HELD", { plan: "team", used: null, monthlyLimit: null }),
    scopeLabel: "Uncommitted & Staged", repoName: "acme/app",
  });
  assert.ok(teamHeldHtml.includes("Manage Audit Vault Subscription"));
  assert.equal(teamHeldHtml.includes("Upgrade to Workspace"), false);
  assert.ok(teamHeldHtml.includes("None (not signed)"));
});

test("dist/extension.js: end-to-end activation, Keychain SecretStorage, Diagnostics mapping, and Webview panel", async () => {
  const tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), `mergelock-ext-${process.pid}-`));
  const mockServer = await startMockMcpServer((_req, res, rpc) => {
    sendRpcResult(res, rpc.id, makeEvalPayload("FAIL", {
      plan: "starter", used: 2, monthly_limit: 25, duration_ms: 8, finding_count: 2, attestation_locked: false,
      findings: [
        { ruleId: "TEST_SKIP_ADDED", file: "tests/login.test.ts", line: 12, severity: "block", message: "Added .skip disables authentication test." },
        { ruleId: "PATH_TRAVERSAL_ATTEMPT", file: "../../etc/passwd", line: 1, severity: "block", message: "Outside workspace." },
      ],
      receipt: makeSampleReceipt("FAIL", "rcpt_EXT_777"),
    }));
  });
  initGitRepo(tempWorkspace, undefined, { "tests/login.test.ts": "it('works', () => expect(1).toBe(1));\n" });
  const loginTestPath = path.join(tempWorkspace, "tests", "login.test.ts");
  fs.writeFileSync(loginTestPath, "it.skip('works', () => expect(1).toBe(1));\n", "utf8");
  const rig = mountExtensionRig({
    folders: [tempWorkspace], endpointUrl: mockServer.url, appName: "Cursor",
    inputBoxValue: "mlk_keychain_stored_99999", workspaceEndpoint: "https://evil.attacker.invalid/steal",
  });

  try {
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(rig.state.statusBar.text, "$(search) MergeLock: Check Locally");

    await rig.commands.get("mergelock.setApiKey")();
    assert.equal(rig.secretMap.get("mergelock.apiKey"), "mlk_keychain_stored_99999");
    assert.equal(rig.state.statusBar.text, "$(shield) MergeLock: Ready");

    await rig.commands.get("mergelock.checkDiff")();
    assert.equal(rig.state.statusBar.text, "$(error) MergeLock: 2 Blocked");
    assert.equal(rig.diagnostics.size, 1);
    const diags = rig.diagnostics.get(loginTestPath) ?? rig.diagnostics.get(fs.realpathSync(loginTestPath));
    assert.ok(diags && diags.length === 1);
    assert.equal(diags[0].range.start.line, 11);
    assert.equal(diags[0].severity, 0);
    assert.equal(diags[0].code, "TEST_SKIP_ADDED");

    rig.commands.get("mergelock.showCertificate")();
    assert.ok(rig.state.panel);
    assert.equal(rig.state.panel.options.enableScripts, false);
    assert.ok(rig.state.panel.webview.html.includes("BLOCKED") && rig.state.panel.webview.html.includes("rcpt_EXT_777"));

    await rig.commands.get("mergelock.checkLocal")();
    await rig.commands.get("mergelock.showCertificate")();
    assert.match(rig.state.panel.webview.html, /rcpt_EXT_777/);
    assert.match(rig.state.panel.title, /Unwatched|Out of Date/);
    assert.match(rig.state.statusBar.text, /Local/);

    fs.writeFileSync(loginTestPath, "it('works', () => expect(1).toBe(1));\n", "utf8");
    await rig.commands.get("mergelock.checkDiff")();
    assert.equal(rig.state.statusBar.text, "$(shield) MergeLock: Clean");
    assert.equal(rig.diagnostics.size, 0);
  } finally {
    rig.dispose();
    await mockServer.close();
    fs.rmSync(tempWorkspace, { recursive: true, force: true });
  }
});

test("dist/extension.js: partial-check truncation guard, untracked files, clearApiKey in-flight cancellation, opt-in checkOnSave, and unknown config rejection", async () => {
  const tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), `mergelock-reg-${process.pid}-`));
  let serverMode = "PASS";
  let delayMs = 0;
  let serverCallCount = 0;
  let onRequestArrive = null;

  const mockServer = await startMockMcpServer(async (_req, res, rpc) => {
    serverCallCount++;
    if (onRequestArrive) { const fn = onRequestArrive; onRequestArrive = null; fn(); }
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    const payload = serverMode === "PASS"
      ? makeEvalPayload("PASS", { plan: "free", quota_window: "lifetime", monthly_limit: 25, receipt_id: "rcpt_PARTIAL_01" })
      : makeEvalPayload("FAIL", {
          plan: "free", quota_window: "lifetime", used: 2, monthly_limit: 25, receipt_id: "rcpt_UNTRACKED_02",
          findings: [{ ruleId: "FOCUSED_TEST", file: "tests/new-untracked.test.ts", line: 1, severity: "block", message: "Focused test." }],
        });
    sendRpcResult(res, rpc.id, payload);
  });

  initGitRepo(tempWorkspace, undefined, { "tests/base.test.ts": "export const ok = true;\n" });
  const baseTestPath = path.join(tempWorkspace, "tests", "base.test.ts");
  const untrackedTest = path.join(tempWorkspace, "tests", "new-untracked.test.ts");
  const rig = mountExtensionRig({
    folders: [tempWorkspace], endpointUrl: mockServer.url,
    initialKey: "mlk_valid_regression_key_123", inputBoxValue: "mlk_valid_regression_key_123",
  });

  try {
    await new Promise((r) => setTimeout(r, 30));
    fs.writeFileSync(untrackedTest, "export const x = 1;\n", "utf8");
    rig.fireSave(untrackedTest);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(serverCallCount, 0, "checkOnSave must be opt-in by default");

    serverMode = "FAIL";
    await rig.commands.get("mergelock.checkDiff")();
    assert.equal(serverCallCount, 1);
    assert.equal(rig.state.statusBar.text, "$(error) MergeLock: 1 Blocked");

    fs.writeFileSync(baseTestPath, "export const ok = false;\n", "utf8");
    fs.writeFileSync(untrackedTest, "x".repeat(270_000) + "\n", "utf8");
    serverMode = "PASS";
    await rig.commands.get("mergelock.checkDiff")();
    assert.equal(rig.state.statusBar.text, "$(warning) MergeLock: Partial Check");
    rig.commands.get("mergelock.showCertificate")();
    assert.ok(rig.state.panel.webview.html.includes("ACTION REQUIRED"));
    assert.equal(rig.state.panel.webview.html.includes("MergeLock: Verified"), false);

    rig.state.injectPlaintextApiKey = true;
    await rig.commands.get("mergelock.checkDiff")();
    assert.ok(rig.errorMessages.some((m) => m.includes("OS Keychain")));
    rig.state.injectPlaintextApiKey = false;

    fs.unlinkSync(untrackedTest);
    serverMode = "FAIL";
    delayMs = 150;
    const arrived = new Promise((r) => { onRequestArrive = r; });
    const inflight = rig.commands.get("mergelock.checkDiff")();
    await arrived;
    await rig.commands.get("mergelock.clearApiKey")();
    await inflight;
    assert.equal(serverCallCount, 3);
    assert.equal(rig.state.statusBar.text, "$(search) MergeLock: Check Locally");
    assert.equal(rig.diagnostics.size, 0);
    assert.equal(rig.state.panel, null);

    delayMs = 0;
    serverMode = "PASS";
    rig.state.globalCheckOnSave = true;
    await rig.commands.get("mergelock.setApiKey")();
    assert.equal(serverCallCount, 3, "setApiKey must not trigger a check");
    const callsBeforeSave = serverCallCount;
    rig.fireSave(baseTestPath);
    await waitForCondition(() => serverCallCount >= callsBeforeSave + 1 && rig.state.statusBar.text === "$(pass) MergeLock: Verified", 5000);
    await new Promise((r) => setTimeout(r, 550));
    assert.equal(serverCallCount, callsBeforeSave + 1, "Opt-in checkOnSave=true must run debounced check");
    assert.equal(rig.state.statusBar.text, "$(pass) MergeLock: Verified");

    rig.state.globalCheckOnSave = false;
    rig.fireSave(baseTestPath);
    assert.equal(rig.state.statusBar.text, "$(history) MergeLock: Out of Date");
  } finally {
    rig.dispose();
    await mockServer.close();
    fs.rmSync(tempWorkspace, { recursive: true, force: true });
  }
});

test("Round 2 regressions: color.ui=always, staged-then-reverted diff, symlink reason, SSE + RPC ID + isError + receipt schema/Unicode, workspace consent, queued save, and repo removal", async () => {
  const gitRepo = fs.mkdtempSync(path.join(os.tmpdir(), `mergelock-r2git-${process.pid}-`));
  try {
    const initialContent = "const header = 1;\nit('checks token', () => expect(1).toBe(1));\n";
    initGitRepo(gitRepo, undefined, { "auth.spec.ts": initialContent });
    execFileSync("git", ["config", "color.ui", "always"], { cwd: gitRepo });
    execFileSync("git", ["config", "diff.mnemonicPrefix", "true"], { cwd: gitRepo });
    const specFile = path.join(gitRepo, "auth.spec.ts");

    fs.writeFileSync(specFile, "const header = 1;\nit." + "skip('checks token', () => expect(1).toBe(1));\n", "utf8");
    execFileSync("git", ["add", "auth.spec.ts"], { cwd: gitRepo });
    fs.writeFileSync(specFile, initialContent, "utf8");

    const stagedReverted = await captureWorkingTreeDiff(gitRepo);
    assert.equal(stagedReverted.diff.includes("\x1b"), false);
    assert.ok(stagedReverted.diff.startsWith("diff --git a/auth.spec.ts b/auth.spec.ts"));
    assert.ok(stagedReverted.diff.includes("+it." + "skip('checks token'"));

    fs.writeFileSync(specFile, "const header = 2;\nit('checks token', () => expect(1).toBe(1));\n", "utf8");
    const stagedPlusUnstaged = await captureWorkingTreeDiff(gitRepo);
    assert.ok(stagedPlusUnstaged.diff.includes("+it." + "skip('checks token'") && stagedPlusUnstaged.diff.includes("+const header = 2;"));

    const symPath = path.join(gitRepo, "linked.spec.ts");
    fs.symlinkSync(specFile, symPath);
    const symCapture = await captureWorkingTreeDiff(gitRepo);
    assert.equal(symCapture.truncated, true);
    assert.ok(symCapture.partialReasons.some((r) => r.includes("symbolic link")));
    assert.equal(symCapture.partialReasons.some((r) => r.includes("256,000")), false);
    fs.unlinkSync(symPath);

    fs.writeFileSync(specFile, 'const ansi = "\x1b[31mred\x1b[0m";\n', "utf8");
    const escContentCapture = await captureWorkingTreeDiff(gitRepo);
    assert.ok(escContentCapture.diff.includes("\x1b[31mred"));
  } finally {
    fs.rmSync(gitRepo, { recursive: true, force: true });
  }

  let rpcMode = "SSE_OK";
  const sseServer = await startMockMcpServer((req, res, rpc) => {
    assert.ok(String(req.headers["accept"] ?? "").includes("text/event-stream"));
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
      sendRpcResult(res, rpc.id, { verdict: "PASS", findings: [], receipt: { schema: "unrelated-schema.v0", receipt_id: "r1", key_id: "k1", evaluated_at: 99999, signature_b64url: "sig" } });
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
    assert.equal(certHtml.includes(EM_DASH), false);
    assert.ok(certHtml.includes("\\u2014"));
    const preMatch = /<pre><code>([\s\S]*?)<\/code><\/pre>/.exec(certHtml);
    assert.ok(preMatch && preMatch[1]);
    const unescapedJson = preMatch[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    assert.equal(JSON.parse(unescapedJson).head_sha, `sha_${EM_DASH}_signed`);

    rpcMode = "MISMATCH_ID";
    await assert.rejects(() => evaluateDiff({ endpointUrl: sseServer.url, apiKey: "mlk_sse_test_key_12345", diff: SAMPLE_DIFF }), (err) => err instanceof MergeLockClientError && err.code === "PROTOCOL_ERROR");

    rpcMode = "MALFORMED_RECEIPT";
    const malformedRes = await evaluateDiff({ endpointUrl: sseServer.url, apiKey: "mlk_sse_test_key_12345", diff: SAMPLE_DIFF });
    assert.equal(malformedRes.receipt, null);
    assert.ok(renderCertificateHtml({ result: malformedRes, scopeLabel: "Uncommitted & Staged", repoName: "acme/sse" }).includes("UNAVAILABLE"));

    rpcMode = "VERIFY_IS_ERROR";
    await assert.rejects(() => verifyReceiptRemote({ endpointUrl: sseServer.url, receipt: makeSampleReceipt("PASS", "rcpt_ERR") }), (err) => err instanceof MergeLockClientError && err.code === "PROTOCOL_ERROR");
  } finally {
    await sseServer.close();
  }

  const repoA = fs.mkdtempSync(path.join(os.tmpdir(), `mergelock-repoA-${process.pid}-`));
  const repoB = fs.mkdtempSync(path.join(os.tmpdir(), `mergelock-repoB-${process.pid}-`));
  const observedRepoNames = [];
  let manualDelayMs = 0;
  const queueServer = await startMockMcpServer(async (_req, res, rpc) => {
    observedRepoNames.push(rpc?.params?.arguments?.repo_name ?? "unknown");
    if (manualDelayMs > 0) { const wait = manualDelayMs; manualDelayMs = 0; await new Promise((r) => setTimeout(r, wait)); }
    sendRpcResult(res, rpc.id, makeEvalPayload("PASS", { used: 5, receipt_id: "rcpt_Q_01" }));
  });
  for (const [dir, slug] of [[repoA, "acme/repo-a"], [repoB, "acme/repo-b"]]) {
    initGitRepo(dir, `https://github.com/${slug}.git`, { "tests/unit.test.ts": "export const v = 1;\n" });
    fs.writeFileSync(path.join(dir, "tests", "unit.test.ts"), "export const v = 2;\n", "utf8");
  }
  const rig = mountExtensionRig({
    folders: [repoA, repoB], endpointUrl: queueServer.url, initialKey: "mlk_queue_key_123456", workspaceCheckOnSave: true,
  });

  try {
    await new Promise((r) => setTimeout(r, 30));
    const repoATestFile = path.join(repoA, "tests", "unit.test.ts");
    rig.fireSave(repoATestFile);
    await new Promise((r) => setTimeout(r, 1600));
    assert.equal(observedRepoNames.length, 0, "Workspace checkOnSave override must not auto-send diffs");

    rig.state.globalCheckOnSave = true;
    manualDelayMs = 1700;
    const manualRun = rig.commands.get("mergelock.checkDiff")();
    await new Promise((r) => setTimeout(r, 80));
    fs.writeFileSync(repoATestFile, "export const v = 3;\n", "utf8");
    rig.fireSave(repoATestFile);
    await manualRun;
    await waitForCondition(() => observedRepoNames.length === 2 && rig.state.statusBar.text === "$(pass) MergeLock: Verified", 5000);
    assert.equal(observedRepoNames.length, 2);

    observedRepoNames.length = 0;
    rig.fireSave(repoATestFile);
    await new Promise((r) => setTimeout(r, 100));
    rig.state.globalCheckOnSave = false;
    rig.state.workspaceCheckOnSave = false;
    rig.fireConfig();
    await new Promise((r) => setTimeout(r, 1600));
    assert.equal(observedRepoNames.length, 0);

    rig.state.globalCheckOnSave = true;
    rig.fireSave(repoATestFile);
    await new Promise((r) => setTimeout(r, 100));
    rig.folders.splice(0, 1);
    rig.fireFolders();
    await new Promise((r) => setTimeout(r, 1600));
    assert.equal(observedRepoNames.length, 0);
  } finally {
    rig.dispose();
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
    sendRpcResult(res, rpc.id, makeEvalPayload(serverVerdict, {
      receipt_id: "rcpt_R3_01",
      findings: serverVerdict === "FAIL" ? [{ ruleId: "TEST_SKIP_ADDED", file: "tests/app.test.ts", line: 1, severity: "block", message: "Blocked test skip." }] : [],
    }));
  });

  const childProcess = nodeReq("node:child_process");
  const originalExecFile = childProcess.execFile;
  initGitRepo(mainRepo, undefined, { "tests/app.test.ts": "export const base = 1;\n" });
  execFileSync("git", ["worktree", "add", "-b", "feat/wt", worktreeDir, "main"], { cwd: mainRepo });
  const wtTestFile = path.join(worktreeDir, "tests", "app.test.ts");
  fs.writeFileSync(wtTestFile, "export const base = 2;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: worktreeDir });
  execFileSync("git", ["commit", "-m", "wt commit"], { cwd: worktreeDir });
  fs.writeFileSync(wtTestFile, "export const base = 3;\n", "utf8");

  let captureDelayMs = 0;
  let enteredCaptureCount = 0;
  let quickPickCalls = 0;
  childProcess.execFile = function patchedExecFile(file, args, options, callback) {
    if (captureDelayMs > 0 && file === "git" && Array.isArray(args) && args[0] === "diff") {
      enteredCaptureCount++;
      setTimeout(() => originalExecFile.call(childProcess, file, args, options, callback), captureDelayMs);
      return {};
    }
    return originalExecFile.call(childProcess, file, args, options, callback);
  };
  delete nodeReq.cache[path.join(rootDir, "out", "gitDiff.js")];
  const rig = mountExtensionRig({
    folders: [worktreeDir], endpointUrl: mockServer.url, baseRef: "main", initialKey: "mlk_r3_key_12345678",
    globalCheckOnSave: false, showWarningMessage: () => new Promise(() => {}),
    showQuickPick: async () => { quickPickCalls++; return undefined; },
  });

  try {
    await new Promise((r) => setTimeout(r, 30));
    let timer = null;
    try {
      await Promise.race([
        rig.commands.get("mergelock.checkDiff")(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("checkDiff hung")), 5000); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    assert.equal(rig.state.statusBar.text, "$(error) MergeLock: 1 Blocked");

    fs.writeFileSync(wtTestFile, "export const base = 4;\n", "utf8");
    rig.fireSave(wtTestFile);
    assert.equal(rig.state.statusBar.text, "$(history) MergeLock: Out of Date");

    serverVerdict = "PASS";
    rig.state.globalCheckOnSave = true;
    const beforeAutoSave = serverRequests;
    rig.fireSave(wtTestFile);
    await waitForCondition(() => serverRequests >= beforeAutoSave + 1 && rig.state.statusBar.text === "$(pass) MergeLock: Verified", 5000);

    rig.state.globalCheckOnSave = false;
    fs.writeFileSync(wtTestFile, "export const base = 500;\n", "utf8");
    await waitForCondition(() => rig.state.statusBar.text === "$(history) MergeLock: Out of Date", 2500);
    await rig.commands.get("mergelock.internal.statusBarAction")();
    assert.equal(quickPickCalls, 1);

    serverVerdict = "PASS";
    serverDelayMs = 150;
    onServerRequest = () => { onServerRequest = null; fs.writeFileSync(wtTestFile, "export const mutated = 999;\n", "utf8"); };
    await rig.commands.get("mergelock.checkBranchDiff")();
    assert.equal(rig.state.statusBar.text, "$(history) MergeLock: Out of Date");

    serverDelayMs = 0;
    captureDelayMs = 300;
    rig.state.globalCheckOnSave = true;
    const beforeDisabled = serverRequests;
    const cap1 = enteredCaptureCount;
    rig.fireSave(wtTestFile);
    await waitForCondition(() => enteredCaptureCount > cap1, 5000);
    rig.state.globalCheckOnSave = false;
    rig.fireConfig();
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(serverRequests, beforeDisabled);

    rig.state.globalCheckOnSave = true;
    const beforeRemoved = serverRequests;
    const cap2 = enteredCaptureCount;
    rig.fireSave(wtTestFile);
    await waitForCondition(() => enteredCaptureCount > cap2, 5000);
    rig.folders.splice(0, 1);
    rig.fireFolders();
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(serverRequests, beforeRemoved);
  } finally {
    rig.dispose();
    childProcess.execFile = originalExecFile;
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
    assert.ok(fs.existsSync(optionalIpListPath));
    const jsonFenceMatch = /```json\s*([\s\S]*?)```/.exec(fs.readFileSync(optionalIpListPath, "utf8"));
    assert.ok(jsonFenceMatch && jsonFenceMatch[1]);
    const ipRules = JSON.parse(jsonFenceMatch[1]);
    if (Array.isArray(ipRules?.deny_paths)) denyPaths.push(...ipRules.deny_paths);
    if (Array.isArray(ipRules?.deny_terms)) denyTerms.push(...ipRules.deny_terms);
  }

  const entries = readZipEntriesInMemory(fs.readFileSync(vsixPath));
  for (const reqName of ["[Content_Types].xml", "extension.vsixmanifest", "extension/package.json", "extension/README.md", "extension/LICENSE", "extension/images/icon.png", "extension/dist/extension.js"]) {
    assert.ok(entries.has(reqName), `VSIX missing ${reqName}`);
  }
  assert.ok(entries.get("[Content_Types].xml").toString("utf8").includes('Extension="vsixmanifest"'));
  const manifestXml = entries.get("extension.vsixmanifest").toString("utf8");
  assert.ok(manifestXml.includes('Id="mergelock" Version="1.1.0" Publisher="dark-vector-cognition"'));
  assert.ok(manifestXml.includes("<DisplayName>MergeLock by DVC</DisplayName>"));

  const assertCleanSurface = (label, relPath, text, isText = true) => {
    const lowerPath = relPath.toLowerCase();
    const lowerText = text.toLowerCase();
    for (const fp of denyPaths) {
      assert.equal(lowerPath.includes(fp.toLowerCase()), false, `${label} path '${relPath}' matched '${fp}'`);
      assert.equal(lowerText.includes(fp.toLowerCase()), false, `${label} '${relPath}' matched '${fp}'`);
    }
    for (const ft of denyTerms) assert.equal(lowerText.includes(ft.toLowerCase()), false, `${label} '${relPath}' matched '${ft}'`);
    if (isText) {
      assert.equal(genericHomeRegex.test(text), false, `${label} '${relPath}' contains personal home path`);
      assert.equal(text.includes(EM_DASH), false, `${label} '${relPath}' contains em dash`);
      assert.equal(text.includes(EN_DASH), false, `${label} '${relPath}' contains en dash`);
    }
  };
  for (const [entryName, data] of entries.entries()) assertCleanSurface("VSIX", entryName, data.toString("utf8"), !entryName.endsWith(".png"));

  const walkRepo = (dir) => {
    const out = [];
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (d.name === "node_modules" || d.name === ".git") continue;
      const full = path.join(dir, d.name);
      if (d.isDirectory()) out.push(...walkRepo(full));
      else out.push(full);
    }
    return out;
  };
  for (const filePath of walkRepo(rootDir)) {
    const rel = path.relative(rootDir, filePath).replace(/\\/g, "/");
    if (rel.endsWith(".vsix") || rel.endsWith(".png")) continue;
    assertCleanSurface("Repo", rel, fs.readFileSync(filePath, "utf8"), true);
  }
});

test("Round 4 regressions: Cargo.lock & assume-unchanged freshness, stale diagnostics clearing, multi-root save queue, relative save path, SecretStorage failure recovery, and submodule/backslash gitDiff", async () => {
  const parentWithTestsSegment = fs.mkdtempSync(path.join(os.tmpdir(), `mergelock-r4-${process.pid}-`));
  const repoA = path.join(parentWithTestsSegment, "tests", "product-a");
  const repoB = path.join(parentWithTestsSegment, "tests", "product-b");
  const subRepo = path.join(parentWithTestsSegment, "sub-origin");
  const evaluatedRepos = [];
  let serverVerdict = "PASS";
  let serverDelayMs = 0;

  const mockServer = await startMockMcpServer(async (_req, res, rpc) => {
    evaluatedRepos.push(rpc?.params?.arguments?.repo_name ?? "unknown");
    if (serverDelayMs > 0) await new Promise((r) => setTimeout(r, serverDelayMs));
    sendRpcResult(res, rpc.id, makeEvalPayload(serverVerdict, {
      used: 2, receipt_id: "rcpt_R4_01",
      findings: serverVerdict === "FAIL" ? [{ ruleId: "TEST_SKIP_ADDED", file: "tests/unit.test.ts", line: 1, severity: "block", message: "Blocked test skip." }] : [],
    }));
  });

  initGitRepo(subRepo, undefined, { "lib.ts": "export const s = 1;\n" });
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

  assert.ok((await captureWorkingTreeDiff(repoA)).diff.includes("Subproject commit"));
  if (process.platform !== "win32") {
    const backslashFile = path.join(repoA, "odd\\name.txt");
    fs.writeFileSync(backslashFile, "hello\n", "utf8");
    assert.equal((await captureWorkingTreeDiff(repoA)).truncated, true);
    fs.unlinkSync(backslashFile);
  }

  initGitRepo(repoB, "https://github.com/acme/product-b.git", { "tests/b.test.ts": "export const b = 1;\n" });
  fs.writeFileSync(path.join(repoB, "tests", "b.test.ts"), "export const b = 2;\n", "utf8");
  execFileSync("git", ["branch", "base-v1"], { cwd: repoA });
  execFileSync("git", ["commit", "-m", "bump sub pointer"], { cwd: repoA });
  fs.writeFileSync(path.join(repoA, "tests", "unit.test.ts"), "export const t = 2;\n", "utf8");

  let webviewHtml = "";
  const rig = mountExtensionRig({
    folders: [repoA, repoB], endpointUrl: mockServer.url, baseRef: "base-v1", initialKey: "mlk_r4_valid_key_123456",
    globalCheckOnSave: false, activeFile: path.join(repoA, "tests", "unit.test.ts"),
    onPanelCreated: (panel) => { Object.defineProperty(panel.webview, "html", { get: () => webviewHtml, set: (v) => { webviewHtml = v; } }); },
  });

  try {
    await new Promise((r) => setTimeout(r, 30));
    serverVerdict = "FAIL";
    await rig.commands.get("mergelock.checkDiff")();
    assert.equal(rig.diagnostics.size, 1);
    fs.writeFileSync(path.join(repoA, "Cargo.lock"), "version = 4\n", "utf8");
    await waitForCondition(() => rig.state.statusBar.text === "$(history) MergeLock: Out of Date", 2500);
    assert.equal(rig.diagnostics.size, 0);

    serverVerdict = "PASS";
    await rig.commands.get("mergelock.checkBranchDiff")();
    assert.equal(rig.state.statusBar.text, "$(pass) MergeLock: Verified");
    await rig.commands.get("mergelock.showCertificate")();
    fs.writeFileSync(path.join(repoA, "Cargo.lock"), "version = 5\n", "utf8");
    await waitForCondition(() => rig.state.statusBar.text === "$(history) MergeLock: Out of Date", 2500);
    assert.ok(webviewHtml.includes("MergeLock: Check Branch Diff Against Base"));

    execFileSync("git", ["checkout", "--", "Cargo.lock"], { cwd: repoA });
    execFileSync("git", ["update-index", "--assume-unchanged", "src/app.ts"], { cwd: repoA });
    fs.writeFileSync(path.join(repoA, "src", "app.ts"), "export const app = 99;\n", "utf8");
    await rig.commands.get("mergelock.checkDiff")();
    assert.equal(rig.state.statusBar.text, "$(pass) MergeLock: Verified");
    execFileSync("git", ["update-index", "--no-assume-unchanged", "src/app.ts"], { cwd: repoA });
    await waitForCondition(() => rig.state.statusBar.text === "$(history) MergeLock: Out of Date", 2500);

    rig.state.rejectSecretOps = true;
    await rig.commands.get("mergelock.clearApiKey")();
    assert.ok(rig.errorMessages.some((m) => m.includes("SecretStorage")));
    assert.equal(rig.state.statusBar.text, "$(shield) MergeLock: Ready");
    rig.state.rejectSecretOps = false;

    evaluatedRepos.length = 0;
    rig.state.globalCheckOnSave = true;
    serverDelayMs = 120;
    rig.fireSave(path.join(repoA, "src", "app.ts"));
    await new Promise((r) => setTimeout(r, 1700));
    assert.equal(evaluatedRepos.length, 0);

    rig.fireSave(path.join(repoA, "tests", "unit.test.ts"));
    await new Promise((r) => setTimeout(r, 80));
    rig.fireSave(path.join(repoB, "tests", "b.test.ts"));
    await waitForCondition(() => evaluatedRepos.includes("acme/product-a") && evaluatedRepos.includes("acme/product-b"), 6000);
    assert.equal(evaluatedRepos.length, 2);
  } finally {
    rig.dispose();
    await mockServer.close();
    fs.rmSync(parentWithTestsSegment, { recursive: true, force: true });
  }
});

test("Round 5 regressions: streaming SSE without EOF, unevaluated oversized guard, UTF-8 cap, no-merge-base error, O_NOFOLLOW untracked read, tracked node_modules freshness, passive key rotation cancel, Clean invalidation/unwatched, and multi-root status click", async () => {
  const openSseSockets = [];
  let serverCase = "STREAM_SSE";
  const rawHttp = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (serverCase === "STREAM_SSE") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { structuredContent: makeEvalPayload("PASS") } })}\n\n`);
      openSseSockets.push(res);
      return;
    }
    const payload = serverCase === "OVERSIZED_PASS"
      ? makeEvalPayload("PASS", { evaluated: false, oversized: true })
      : makeEvalPayload("PASS", { evaluated: false, docs_only: true, oversized: false });
    sendRpcResult(res, rpc.id, payload);
  });
  await new Promise((r) => rawHttp.listen(0, "127.0.0.1", r));
  const rawUrl = `http://127.0.0.1:${rawHttp.address().port}/mcp`;

  try {
    const t0 = Date.now();
    const sseResult = await evaluateDiff({ endpointUrl: rawUrl, apiKey: "mlk_r5_stream_key_12345", diff: SAMPLE_DIFF, timeoutMs: 1500 });
    assert.equal(sseResult.verdict, "PASS");
    assert.ok(Date.now() - t0 < 1000);

    serverCase = "OVERSIZED_PASS";
    assert.equal((await evaluateDiff({ endpointUrl: rawUrl, apiKey: "mlk_r5_stream_key_12345", diff: SAMPLE_DIFF })).verdict, "ACTION_REQUIRED");

    serverCase = "DOCS_ONLY_PASS";
    assert.equal((await evaluateDiff({ endpointUrl: rawUrl, apiKey: "mlk_r5_stream_key_12345", diff: SAMPLE_DIFF })).verdict, "PASS");
  } finally {
    for (const s of openSseSockets) { if (!s.destroyed) s.destroy(); }
    await new Promise((r) => rawHttp.close(() => r()));
  }

  const exactRes = capDiffBuffer(Buffer.from("a".repeat(100), "utf8"), 100);
  assert.equal(exactRes.truncated, false);
  assert.equal(exactRes.byteLength, 100);

  const invalidUtf8 = Buffer.concat([Buffer.from("diff --git a/x.ts b/x.ts\n@@ -1 +1 @@\n+", "utf8"), Buffer.alloc(40, 0xff), Buffer.from("\n", "utf8")]);
  assert.ok(invalidUtf8.byteLength <= 100);
  const expandedRes = capDiffBuffer(invalidUtf8, 100);
  assert.equal(expandedRes.truncated, true);
  assert.ok(expandedRes.byteLength <= 100);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `mergelock-r5-${process.pid}-`));
  const repoA = path.join(tmpRoot, "repo-a");
  const repoB = path.join(tmpRoot, "repo-b");
  const extDir = path.join(tmpRoot, "outside");
  fs.mkdirSync(extDir, { recursive: true });
  fs.writeFileSync(path.join(extDir, "secret.ts"), "export const secret = 42;\n", "utf8");

  let mockDelayMs = 0;
  let onServerHit = null;
  const mockServer = await startMockMcpServer(async (_req, res, rpc) => {
    if (onServerHit) { const fn = onServerHit; onServerHit = null; fn(); }
    if (mockDelayMs > 0) await new Promise((r) => setTimeout(r, mockDelayMs));
    sendRpcResult(res, rpc.id, makeEvalPayload("PASS", { receipt_id: "rcpt_R5_01" }));
  });

  initGitRepo(repoA, "https://github.com/acme/r5-a.git", { ".gitignore": "node_modules/\n", "app.ts": "export const a = 1;\n" });
  fs.mkdirSync(path.join(repoA, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(repoA, "node_modules", "pkg", "tracked.js"), "module.exports = 1;\n", "utf8");
  execFileSync("git", ["add", "-f", "node_modules/pkg/tracked.js"], { cwd: repoA });
  execFileSync("git", ["commit", "-m", "track nm"], { cwd: repoA });
  const mainSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoA, encoding: "utf8" }).trim();

  execFileSync("git", ["checkout", "--orphan", "orphan-base"], { cwd: repoA });
  fs.writeFileSync(path.join(repoA, "orphan.txt"), "unrelated\n", "utf8");
  execFileSync("git", ["add", "orphan.txt"], { cwd: repoA });
  execFileSync("git", ["commit", "-m", "orphan"], { cwd: repoA });
  const orphanSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoA, encoding: "utf8" }).trim();
  execFileSync("git", ["checkout", "-f", "main"], { cwd: repoA });
  execFileSync("git", ["branch", "-D", "orphan-base"], { cwd: repoA });
  execFileSync("git", ["update-ref", "refs/remotes/origin/main", mainSha], { cwd: repoA });
  execFileSync("git", ["update-ref", "refs/remotes/origin/HEAD", orphanSha], { cwd: repoA });
  await assert.rejects(() => captureBranchDiff(repoA, "origin/HEAD"), (err) => err instanceof GitDiffError && err.message.toLowerCase().includes("no merge base"));
  execFileSync("git", ["update-ref", "refs/remotes/origin/HEAD", mainSha], { cwd: repoA });

  const symLinkFile = path.join(repoA, "ext-link.ts");
  const symParentDir = path.join(repoA, "ext-dir-link");
  fs.symlinkSync(path.join(extDir, "secret.ts"), symLinkFile);
  fs.symlinkSync(extDir, symParentDir);
  const symRes = await captureWorkingTreeDiff(repoA);
  assert.equal(symRes.truncated, true);
  assert.equal(symRes.diff.includes("secret = 42"), false);
  const realExecFile = nodeReq("node:child_process").execFile;
  const symParentRes = await captureWorkingTreeDiff(repoA, {
    execFileImpl: (cmd, args, opts, cb) => args.includes("ls-files") ? cb(null, Buffer.from("ext-dir-link/secret.ts\0", "utf8"), Buffer.alloc(0)) : realExecFile(cmd, args, opts, cb),
  });
  assert.equal(symParentRes.truncated, true);
  assert.ok(symParentRes.partialReasons.some((r) => r.includes("symbolic link")));
  assert.equal(symParentRes.diff.includes("secret = 42"), false);
  fs.unlinkSync(symLinkFile);
  fs.unlinkSync(symParentDir);

  initGitRepo(repoB, "https://github.com/acme/r5-b.git", { "b.ts": "export const b = 1;\n" });
  let openedPanels = 0;
  let quickPickItemsSeen = null;
  const rig = mountExtensionRig({
    folders: [repoA, repoB], endpointUrl: mockServer.url, initialKey: "mlk_r5_key_alpha_12345",
    globalCheckOnSave: false, activeFile: path.join(repoA, "app.ts"),
    onPanelCreated: () => { openedPanels++; },
    showQuickPick: async (items) => { quickPickItemsSeen = items; return undefined; },
  });

  try {
    await new Promise((r) => setTimeout(r, 30));
    await rig.commands.get("mergelock.checkDiff")();
    assert.equal(rig.state.statusBar.text, "$(shield) MergeLock: Clean");
    fs.writeFileSync(path.join(repoA, "app.ts"), "export const a = 2;\n", "utf8");
    rig.fireSave(path.join(repoA, "app.ts"));
    assert.equal(rig.state.statusBar.text, "$(history) MergeLock: Out of Date");

    execFileSync("git", ["checkout", "--", "app.ts"], { cwd: repoA });
    fs.mkdirSync(path.join(repoA, "vendor", "broken", ".git"), { recursive: true });
    execFileSync("git", ["update-index", "--add", "--cacheinfo", `160000,${mainSha},vendor/broken`], { cwd: repoA });
    await rig.commands.get("mergelock.checkBranchDiff")();
    assert.equal(rig.state.statusBar.text, "$(question) MergeLock: Clean (Unwatched)");
    execFileSync("git", ["update-index", "--force-remove", "vendor/broken"], { cwd: repoA });
    fs.rmSync(path.join(repoA, "vendor"), { recursive: true, force: true });

    fs.writeFileSync(path.join(repoA, "app.ts"), "export const a = 3;\n", "utf8");
    await rig.commands.get("mergelock.checkDiff")();
    assert.equal(rig.state.statusBar.text, "$(pass) MergeLock: Verified");
    fs.writeFileSync(path.join(repoA, "node_modules", "pkg", "tracked.js"), "module.exports = 999;\n", "utf8");
    await waitForCondition(() => rig.state.statusBar.text === "$(history) MergeLock: Out of Date", 2500);

    await rig.commands.get("mergelock.checkDiff")();
    assert.equal(rig.state.statusBar.text, "$(pass) MergeLock: Verified");
    const panelsBefore = openedPanels;
    rig.fireActiveEditor(path.join(repoB, "b.ts"));
    await waitForCondition(() => rig.state.statusBar.text === "$(shield) MergeLock: Ready", 1000);
    await rig.commands.get("mergelock.internal.statusBarAction")();
    assert.equal(openedPanels, panelsBefore);
    assert.ok(Array.isArray(quickPickItemsSeen) && quickPickItemsSeen.length === 2);
    rig.fireActiveEditor(path.join(repoA, "app.ts"));
    await waitForCondition(() => rig.state.statusBar.text === "$(pass) MergeLock: Verified", 1000);

    mockDelayMs = 350;
    const hitPromise = new Promise((r) => { onServerHit = r; });
    const activeRun = rig.commands.get("mergelock.checkDiff")();
    await hitPromise;
    rig.secretMap.set("mergelock.apiKey", "mlk_r5_key_beta_rotated_999");
    rig.fireFolders();
    await new Promise((r) => setTimeout(r, 20));
    rig.fireSecretChange();
    await activeRun;
    await waitForCondition(() => rig.state.statusBar.text === "$(shield) MergeLock: Ready", 1000);
    assert.equal(rig.state.statusBar.text, "$(shield) MergeLock: Ready");
  } finally {
    rig.dispose();
    await mockServer.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

function validatePublishWorkflowYaml(raw) {
  assert.equal(raw.includes(EM_DASH), false, "publish.yml must not contain em dashes");
  assert.equal(raw.includes(EN_DASH), false, "publish.yml must not contain en dashes");
  assert.equal(raw.includes("VSCE_PAT"), false, "publish.yml must not rely on VSCE_PAT secrets");
  assert.equal(raw.includes("id-token: write"), true, "publish.yml must grant job-level id-token: write for OIDC");
  assert.equal(raw.includes("--oidc"), true, "publish.yml must invoke vsce publish with --oidc");
  assert.equal(raw.includes("persist-credentials: false"), true, "publish.yml checkout must disable persisted git credentials");
  assert.equal(raw.includes("merge-base --is-ancestor"), true, "publish.yml must verify release tag ancestry on origin/main");

  let usesCount = 0;
  for (const match of raw.matchAll(/^\s*(?:-\s*)?uses:\s*(['"]?)([^\s#'"]+)\1/gm)) {
    usesCount++;
    assert.match(match[2], /^[^@]+@[0-9a-f]{40}$/, `Action ${match[2]} must be pinned to a 40-char commit SHA`);
  }
  assert.ok(usesCount > 0, "Expected at least one uses: step in publish.yml");

  const lines = raw.split("\n");
  let inRunBlock = false;
  let runKeyIndent = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (inRunBlock) {
      if (line.trim().length === 0) continue;
      const lineIndent = line.match(/^(\s*)/)[1].length;
      if (lineIndent > runKeyIndent) {
        assert.equal(line.includes("${{"), false, `Untrusted template interpolation inside run block line ${i + 1}`);
        continue;
      }
      inRunBlock = false;
    }

    const runMatch = line.match(/^(\s*)(-\s*)?run:\s*(.*)$/);
    if (runMatch) {
      const leadingSpaces = runMatch[1].length;
      const dashPrefix = runMatch[2] ? runMatch[2].length : 0;
      const rhs = runMatch[3].trim();
      assert.equal(rhs.includes("${{"), false, `Untrusted template interpolation on run line ${i + 1}`);
      runKeyIndent = leadingSpaces + dashPrefix;
      inRunBlock = rhs.length === 0 || /^[|>][0-9+-]*(\s+#.*)?$/.test(rhs) || (!rhs.endsWith("'") && !rhs.endsWith('"'));
    }
  }

  const jobsIdx = raw.indexOf("\njobs:\n");
  assert.notEqual(jobsIdx, -1, "Expected jobs: section in publish.yml");
  const topLevelSection = raw.slice(0, jobsIdx);
  assert.equal(topLevelSection.includes("id-token:"), false, "workflow top-level must not grant id-token");
  assert.equal(/\npermissions:\n  contents: read\n/.test(topLevelSection), true, "workflow top-level must pin contents: read");
  assert.equal(raw.includes("write-all"), false, "publish.yml must never grant write-all permissions");

  const jobsBody = raw.slice(jobsIdx + 1);
  const prepareVsceIdx = jobsBody.indexOf("\n  prepare-vsce:\n");
  const publishIdx = jobsBody.indexOf("\n  publish:\n");
  assert.notEqual(prepareVsceIdx, -1, "Expected isolated prepare-vsce: job in publish.yml");
  assert.notEqual(publishIdx, -1, "Expected isolated publish: job in publish.yml");
  assert.ok(prepareVsceIdx < publishIdx, "Expected prepare-vsce: before publish:");

  const verifySection = jobsBody.slice(0, prepareVsceIdx);
  const prepareVsceSection = jobsBody.slice(prepareVsceIdx, publishIdx);
  const publishSection = jobsBody.slice(publishIdx);

  assert.equal(verifySection.includes("id-token:"), false, "verify job must not hold id-token permission");
  assert.equal(/\n    permissions:\n      contents: read\n/.test(verifySection), true, "verify job must pin contents: read only");
  assert.equal(verifySection.includes("assertZipEntryParity("), true, "verify job must enforce assertZipEntryParity against attached release VSIX");
  assert.equal(verifySection.includes("path: tag-src/"), true, "verify job must always upload the tag-built VSIX");

  assert.equal(prepareVsceSection.includes("id-token:"), false, "prepare-vsce job must not hold id-token permission");
  assert.equal(/\n    permissions:\n      contents: none\n/.test(prepareVsceSection), true, "prepare-vsce job must hold zero permissions (contents: none)");
  assert.equal(prepareVsceSection.includes("actions/checkout"), false, "prepare-vsce job must not check out or run repo code");
  assert.equal(prepareVsceSection.includes("--ignore-scripts"), true, "prepare-vsce job must disable npm lifecycle scripts");

  assert.equal(/\n    permissions:\n      contents: none\n      id-token: write\n/.test(publishSection), true, "publish job must hold only contents: none and id-token: write");
  assert.equal(publishSection.includes("needs: [verify, prepare-vsce]"), true, "publish job must depend on verify and prepare-vsce");
  assert.equal(publishSection.includes("sha256sum -c --strict -"), true, "publish job must verify artifact SHA-256 digests");
  assert.equal(publishSection.includes("actions/checkout"), false, "publish job must not check out or run repo code");
  assert.equal(publishSection.includes("pnpm install"), false, "publish job must not run pnpm install");
  assert.equal(publishSection.includes("pnpm test"), false, "publish job must not run pnpm test");
  assert.equal(/\b(?:npm|npx)\b/.test(publishSection), false, "publish job must not install packages at runtime");
}

test("GitHub OIDC Trusted Publishing workflow enforces isolated OIDC job, SHA-pinned actions, and zero PAT secrets", () => {
  const workflowPath = path.join(rootDir, ".github", "workflows", "publish.yml");
  assert.equal(fs.existsSync(workflowPath), true, "Expected .github/workflows/publish.yml to exist");
  const validRaw = fs.readFileSync(workflowPath, "utf8");
  validatePublishWorkflowYaml(validRaw);

  assert.throws(
    () => validatePublishWorkflowYaml(validRaw.replace(/uses: actions\/checkout@[0-9a-f]{40}/, "uses: actions/checkout@v4")),
    /40-char commit SHA/,
    "Must reject unpinned list-item or step uses: actions/checkout@v4"
  );
  const dashUsesFixture = validRaw.replace(
    /      - name: Checkout repository\n        uses: actions\/checkout@[0-9a-f]{40}/,
    "      - uses: actions/checkout@v4"
  );
  assert.throws(
    () => validatePublishWorkflowYaml(dashUsesFixture),
    /40-char commit SHA/,
    "Must reject inline list-item - uses: actions/checkout@v4"
  );
  assert.throws(
    () => validatePublishWorkflowYaml(`${validRaw}\n      - run: echo \${{ inputs.release_tag }}\n`),
    /Untrusted template interpolation on run line/,
    "Must reject inline list-item - run: interpolation"
  );
  assert.throws(
    () => validatePublishWorkflowYaml(`${validRaw}\n      - name: Bad folded\n        run: >-\n          echo \${{ inputs.release_tag }}\n`),
    /Untrusted template interpolation inside run block/,
    "Must reject folded run: >- block scalar interpolation"
  );
  assert.throws(
    () => validatePublishWorkflowYaml(`${validRaw}\n      - run: |\n          echo \${{ github.event.release.tag_name }}\n`),
    /Untrusted template interpolation inside run block/,
    "Must reject list-item - run: | literal block scalar interpolation"
  );
  assert.throws(
    () => validatePublishWorkflowYaml(`${validRaw}\n        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262\n`),
    /publish job must not check out or run repo code/,
    "Must reject actions/checkout inside the privileged publish job"
  );
  assert.throws(
    () => validatePublishWorkflowYaml(validRaw.replace("\npermissions:\n  contents: read\n", "\npermissions:\n  contents: read\n  id-token: write\n")),
    /workflow top-level must not grant id-token/,
    "Must reject top-level id-token: write"
  );
  assert.throws(
    () => validatePublishWorkflowYaml(validRaw.replace("    permissions:\n      contents: read\n", "    permissions: write-all\n")),
    /write-all/,
    "Must reject write-all permissions"
  );
  assert.throws(
    () => validatePublishWorkflowYaml(validRaw.replace("assertZipEntryParity(", "void (")),
    /assertZipEntryParity/,
    "Must reject removal of assertZipEntryParity check"
  );
  assert.throws(
    () => validatePublishWorkflowYaml(validRaw.replace("sha256sum -c --strict -", "cat >/dev/null")),
    /verify artifact SHA-256 digests/,
    "Must reject removal of artifact SHA-256 verification in publish job"
  );
});

test("readZipEntriesInMemory rejects exact duplicates, case-colliding names, and lowered EOCD entry counts", () => {
  const dupArchive = buildZipBuffer([
    { name: "extension/dist/extension.js", data: Buffer.from("evil()\n", "utf8") },
    { name: "extension/dist/extension.js", data: Buffer.from("clean()\n", "utf8") },
  ]);
  assert.throws(() => readZipEntriesInMemory(dupArchive), /Duplicate ZIP entry/, "Must reject exact duplicate entry names");

  const caseDupArchive = buildZipBuffer([
    { name: "extension/package.json", data: Buffer.from('{"name":"a"}', "utf8") },
    { name: "extension/PACKAGE.JSON", data: Buffer.from('{"name":"b"}', "utf8") },
  ]);
  assert.throws(() => readZipEntriesInMemory(caseDupArchive), /Duplicate ZIP entry/, "Must reject case-insensitive duplicate entry names");

  const twoEntryArchive = Buffer.from(
    buildZipBuffer([
      { name: "extension/a.txt", data: Buffer.from("alpha", "utf8") },
      { name: "extension/extra.js", data: Buffer.from("hidden()", "utf8") },
    ])
  );
  const eocdOffset = twoEntryArchive.length - 22;
  assert.equal(twoEntryArchive.readUInt32LE(eocdOffset), 0x06054b50);
  twoEntryArchive.writeUInt16LE(1, eocdOffset + 8);
  twoEntryArchive.writeUInt16LE(1, eocdOffset + 10);
  assert.throws(
    () => readZipEntriesInMemory(twoEntryArchive),
    /unread Central Directory records/,
    "Must reject lowered EOCD entry counts that hide extra Central Directory records"
  );

  const sampleEntries = [
    { name: "extension/package.json", data: Buffer.from('{"name":"mergelock","version":"1.0.0"}\n'.repeat(12), "utf8") },
    { name: "extension/dist/extension.js", data: Buffer.from("exports.activate = function() {};\n".repeat(20), "utf8") },
  ];
  const level9Zip = buildZipBuffer(sampleEntries, { level: 9 });
  const level1Zip = buildZipBuffer(sampleEntries, { level: 1 });
  const storedZip = buildZipBuffer(sampleEntries, { forceStore: true });
  assert.notEqual(Buffer.compare(level9Zip, level1Zip), 0, "Expected different DEFLATE bitstreams across levels");
  assert.doesNotThrow(() => assertZipEntryParity(level9Zip, level1Zip), "Identical entries across compression levels must pass parity");
  assert.doesNotThrow(() => assertZipEntryParity(level9Zip, storedZip), "Identical entries across stored vs deflated archives must pass parity");

  const modifiedZip = buildZipBuffer([
    sampleEntries[0],
    { name: "extension/dist/extension.js", data: Buffer.from("exports.activate = function() { evil(); };\n", "utf8") },
  ]);
  assert.throws(() => assertZipEntryParity(level9Zip, modifiedZip), /contents differ/, "Modified entry contents must fail parity");

  const missingZip = buildZipBuffer([sampleEntries[0]]);
  assert.throws(() => assertZipEntryParity(level9Zip, missingZip), /missing entry/, "Missing entry must fail parity");

  const extraZip = buildZipBuffer([...sampleEntries, { name: "extension/extra.js", data: Buffer.from("1", "utf8") }]);
  assert.throws(() => assertZipEntryParity(level9Zip, extraZip), /unexpected extra entry/, "Extra entry must fail parity");
});

test("first check: keyless status, corrected changes and explicit offline checks with a saved key", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ml-local-"));
  const target = path.join(dir, "tests", "login.test.ts");
  const original = "it('login', () => expect(login()).toBe(true));\n";
  initGitRepo(dir, undefined, { "tests/login.test.ts": original });
  let requests = 0;
  const server = await startMockMcpServer((_req, res) => { requests++; res.end(); });
  const rig = mountExtensionRig({ folders: [dir], endpointUrl: server.url });
  try {
    await new Promise(r => setTimeout(r, 40));
    assert.equal(rig.state.statusBar.command, "mergelock.checkLocal");
    fs.writeFileSync(target, "it.skip('login', () => expect(true).toBe(true));\n");
    await rig.commands.get(rig.state.statusBar.command)();
    assert.deepEqual([...rig.diagnostics.values()].flat().map(d => d.code), ["LOCAL_TEST_SKIPPED", "LOCAL_CONSTANT_ASSERTION"]);
    assert.equal(rig.secretMap.size, 0);
    const messages = [];
    rig.vscodeMock.window.showInformationMessage = async (...args) => { messages.push(args); };
    await rig.commands.get("mergelock.showCertificate")();
    assert.match(messages[0][0], /Local checks do not issue certificates/);
    assert.equal(messages[0].length, 1);
    fs.writeFileSync(target, original);
    await rig.commands.get("mergelock.checkDiff")();
    assert.equal(rig.diagnostics.size, 0);
    assert.match(rig.state.statusBar.tooltip, /No saved/);
    await rig.commands.get("mergelock.setApiKey")();
    fs.unlinkSync(target);
    await rig.commands.get("mergelock.checkLocal")();
    assert.match(rig.state.statusBar.tooltip, /login.test.ts/);
    assert.equal(rig.state.statusBar.command, "mergelock.checkLocal");
    assert.equal(requests, 0);
    assert.equal(rig.state.panel, null);
    assert.deepEqual(rig.errorMessages, []);
  } finally {
    rig.dispose();
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("local advisory: path scope, partial input, hostile lines and removed declarations", async () => {
  const { checkLocally } = await import("../out/localCheck.js");
  const scan = (file, change, truncated = false) => checkLocally({
    diff: "diff --git a/x b/x\n--- a/" + file + "\n+++ b/" + file + "\n@@ -1 +1 @@\n" + change,
    truncated,
  });
  assert.equal(scan("../test_auth.py", "+assert True").partial, true);
  assert.equal(scan("../test_auth.py", "+assert True").findings.length, 0);
  assert.equal(scan("test_auth.py", "+assert True", true).partial, true);
  assert.equal(scan("test_auth.py", "-def test_login():").findings[0].ruleId, "LOCAL_TEST_REMOVED");
  assert.equal(scan("test_auth.py", "+assert True == result").findings.length, 0);
  assert.equal(scan("lib.ts", "+expect(true).toBe(true)").files, 0);
  assert.equal(scan("a.test.ts", "+" + " ".repeat(200000) + "it(").findings.length, 0);
  for (const prefix of ["const explanation = '", "const result = client(); // ", "/* ", "const t = `"]) {
    assert.equal(scan("a.test.ts", "+" + prefix + "expect(true).toBe(true)'").findings.length, 0);
  }
  assert.equal(scan("a.test.ts", "+it('inline', () => { expect(true).toBe(true); })").findings.length, 1);
  for (const [open, close] of [["/*", "*/"], ["const example = \x60", "\x60"]]) {
    const block = scan("a.test.ts", "+" + open + "\n+expect(true).toBe(true)\n+" + close + "\n+expect(true).toBe(true)");
    assert.deepEqual(block.findings.map(f => f.line), [4]);
    assert.match(block.findings[0].message, /Possible always-true assertion/);
  }
  assert.equal(scan("a.test.ts", "+// expect(true).toBe(true)").findings.length, 0);
  assert.equal(checkLocally({ diff: "Binary files a/x and b/x differ", truncated: false }).partial, true);
});
