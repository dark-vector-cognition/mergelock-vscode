import { randomUUID } from "node:crypto";
import { validateBaseRef } from "./gitDiff.js";

export const DEFAULT_ENDPOINT_URL = "https://mergelock.darkvectorcognition.ai/mcp";
export const DEFAULT_BASE_REF = "origin/HEAD";
export const DEFAULT_CHECK_ON_SAVE = false;
export const MCP_PROTOCOL_VERSION = "2025-03-26";
export const MCP_TOOL_VERIFY_DIFF = "mergelock_verify_diff";
export const MCP_TOOL_EVALUATE_DIFF_ALIAS = "mergelock_evaluate_diff";
export const MCP_TOOL_VERIFY_RECEIPT = "mergelock_verify_receipt";
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

const ALLOWED_SETTING_KEYS = new Set(["endpointUrl", "baseRef", "checkOnSave"]);
const API_KEY_RE = /^mlk_[A-Za-z0-9_-]{8,256}$/;

export type MergeLockVerdict = "PASS" | "FAIL" | "ACTION_REQUIRED" | "HELD";
export type FindingSeverity = "block" | "warn";

export interface MergeLockFinding {
  ruleId: string;
  file: string;
  line: number;
  severity: FindingSeverity;
  side?: string;
  message: string;
}
export interface MergeLockReceiptV2 {
  schema: "mergelock-receipt.v2" | string;
  receipt_id: string;
  key_id: string;
  source?: "github_app" | "mcp" | string;
  installation_blind_id: string;
  repo_blind_id: string;
  pr_number?: number | null;
  base_sha?: string | null;
  head_sha: string;
  diff_sha256: string | null;
  diff_digest_mode?: "full" | "prefix_250kb" | "unavailable" | string;
  engine_version: string;
  verdict: MergeLockVerdict | string;
  finding_count: number;
  rule_ids: string[];
  evaluated_at: string;
  prev_receipt_sha256: string;
  receipt_sha256: string;
  signature_b64url: string;
}
export interface ValidatedSettings {
  endpointUrl: string;
  baseRef: string;
  checkOnSave: boolean;
}
export interface EvaluateDiffRequest {
  endpointUrl: string;
  apiKey: string;
  diff: string;
  repoName?: string;
  headSha?: string | null;
  prBody?: string;
  userAgent?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}
export interface EvaluateDiffResult {
  verdict: MergeLockVerdict;
  evaluated: boolean;
  quotaExceeded: boolean;
  consumesQuota: boolean;
  docsOnly: boolean;
  oversized: boolean;
  plan: string | null;
  quotaWindow: "lifetime" | "monthly" | null;
  used: number | null;
  monthlyLimit: number | null;
  repoLimit: number | null;
  changedFiles: number;
  durationMs: number | null;
  findingCount: number;
  findings: MergeLockFinding[];
  reason: string | null;
  summary: string | null;
  upgradeUrl: string | null;
  receiptId: string | null;
  vaultUrl: string | null;
  attestationLocked: boolean;
  receipt: MergeLockReceiptV2 | null;
  checkedAt: string;
}
export interface VerifyReceiptRequest {
  endpointUrl: string;
  receipt: MergeLockReceiptV2 | Record<string, unknown>;
  userAgent?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}
export interface VerifyReceiptResult {
  valid: boolean;
  schema: string | null;
  keyId: string | null;
  receiptId: string | null;
  receiptSha256: string | null;
  reason: string | null;
}
export type MergeLockErrorCode =
  "AUTH_ERROR" | "RATE_LIMITED" | "BAD_DIFF" | "NETWORK_ERROR" | "INVALID_CONFIG" | "PROTOCOL_ERROR";

export class MergeLockClientError extends Error {
  readonly code: MergeLockErrorCode;
  readonly httpStatus?: number;
  readonly retryAfterSec?: number;
  constructor(code: MergeLockErrorCode, message: string, opts?: { httpStatus?: number; retryAfterSec?: number }) {
    super(message);
    this.name = "MergeLockClientError";
    this.code = code;
    this.httpStatus = opts?.httpStatus;
    this.retryAfterSec = opts?.retryAfterSec;
  }
}
function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "[::1]" || lower === "::1";
}
export function validateEndpointUrl(rawUrl: string): string {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new MergeLockClientError("INVALID_CONFIG", "MergeLock endpointUrl must be a non-empty HTTPS URL.");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new MergeLockClientError(
      "INVALID_CONFIG",
      `Invalid MergeLock endpointUrl '${rawUrl}'. Expected an HTTPS URL such as ${DEFAULT_ENDPOINT_URL}.`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new MergeLockClientError("INVALID_CONFIG", "MergeLock endpointUrl must not embed URL credentials.");
  }
  if (parsed.protocol === "https:") {
    return parsed.toString();
  }
  if (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname)) {
    return parsed.toString();
  }
  throw new MergeLockClientError(
    "INVALID_CONFIG",
    "MergeLock endpointUrl must use https:// (http:// is allowed only for localhost testing).",
  );
}
export function validateSettings(raw: Record<string, unknown>): ValidatedSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new MergeLockClientError("INVALID_CONFIG", "MergeLock configuration must be a settings object.");
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_SETTING_KEYS.has(key)) {
      if (key.toLowerCase().includes("key") || key.toLowerCase().includes("token")) {
        throw new MergeLockClientError(
          "INVALID_CONFIG",
          `Plaintext credential key 'mergelock.${key}' is forbidden in settings.json. Remove it and run 'MergeLock: Set Workspace API Key' to store your key in OS Keychain.`,
        );
      }
      throw new MergeLockClientError(
        "INVALID_CONFIG",
        `Unknown MergeLock setting 'mergelock.${key}'. Allowed settings: endpointUrl, baseRef, checkOnSave.`,
      );
    }
  }
  const endpointRaw = raw.endpointUrl === undefined ? DEFAULT_ENDPOINT_URL : raw.endpointUrl;
  if (typeof endpointRaw !== "string") {
    throw new MergeLockClientError("INVALID_CONFIG", "Setting 'mergelock.endpointUrl' must be a string.");
  }
  const endpointUrl = validateEndpointUrl(endpointRaw);
  const baseRefRaw = raw.baseRef === undefined ? DEFAULT_BASE_REF : raw.baseRef;
  if (typeof baseRefRaw !== "string") {
    throw new MergeLockClientError("INVALID_CONFIG", "Setting 'mergelock.baseRef' must be a string.");
  }
  let baseRef: string;
  try {
    baseRef = validateBaseRef(baseRefRaw);
  } catch (err) {
    throw new MergeLockClientError(
      "INVALID_CONFIG",
      err instanceof Error ? err.message : "Invalid mergelock.baseRef setting.",
    );
  }
  const checkOnSaveRaw = raw.checkOnSave === undefined ? DEFAULT_CHECK_ON_SAVE : raw.checkOnSave;
  if (typeof checkOnSaveRaw !== "boolean") {
    throw new MergeLockClientError("INVALID_CONFIG", "Setting 'mergelock.checkOnSave' must be a boolean.");
  }
  return { endpointUrl, baseRef, checkOnSave: checkOnSaveRaw };
}
export function normalizeApiKey(rawKey: string): string {
  if (typeof rawKey !== "string") {
    throw new MergeLockClientError("AUTH_ERROR", "MergeLock API key must be a non-empty string.");
  }
  let trimmed = rawKey.trim();
  if (/^bearer\s+/i.test(trimmed)) {
    trimmed = trimmed.replace(/^bearer\s+/i, "").trim();
  }
  if (!API_KEY_RE.test(trimmed)) {
    throw new MergeLockClientError(
      "AUTH_ERROR",
      "Invalid MergeLock API key format. Expected a key starting with 'mlk_'.",
    );
  }
  return trimmed;
}
function isRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === "object" && !Array.isArray(val));
}

function parseFinding(raw: unknown): MergeLockFinding | null {
  if (!isRecord(raw)) return null;
  const ruleIdRaw = typeof raw.ruleId === "string" ? raw.ruleId : raw.rule_id;
  const fileRaw = raw.file;
  const messageRaw = raw.message;
  if (typeof ruleIdRaw !== "string" || typeof fileRaw !== "string" || typeof messageRaw !== "string") {
    return null;
  }
  const lineNum =
    typeof raw.line === "number" && Number.isFinite(raw.line) ? Math.max(1, Math.trunc(raw.line)) : 1;
  const sevRaw = typeof raw.severity === "string" ? raw.severity.toLowerCase() : "block";
  const severity: FindingSeverity =
    sevRaw === "warn" || sevRaw === "warning" || sevRaw === "info" ? "warn" : "block";
  return {
    ruleId: ruleIdRaw,
    file: fileRaw,
    line: lineNum,
    severity,
    ...(typeof raw.side === "string" ? { side: raw.side } : {}),
    message: messageRaw,
  };
}
function parseSafeHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}
function parseQuotaWindow(raw: unknown, plan: string | null): "lifetime" | "monthly" | null {
  if (raw === "lifetime" || raw === "monthly") return raw;
  if (plan === "free") return "lifetime";
  if (plan === "pro" || plan === "team" || plan === "starter" || plan === "workspace") return "monthly";
  return null;
}
function parseReceiptObject(raw: unknown): MergeLockReceiptV2 | null {
  if (!isRecord(raw)) return null;
  if (
    raw.schema !== "mergelock-receipt.v2" ||
    typeof raw.receipt_id !== "string" ||
    raw.receipt_id.length === 0 ||
    typeof raw.key_id !== "string" ||
    raw.key_id.length === 0 ||
    typeof raw.installation_blind_id !== "string" ||
    typeof raw.repo_blind_id !== "string" ||
    typeof raw.head_sha !== "string" ||
    (typeof raw.diff_sha256 !== "string" && raw.diff_sha256 !== null) ||
    typeof raw.engine_version !== "string" ||
    typeof raw.verdict !== "string" ||
    typeof raw.finding_count !== "number" ||
    !Number.isFinite(raw.finding_count) ||
    !Array.isArray(raw.rule_ids) ||
    !raw.rule_ids.every((item) => typeof item === "string") ||
    typeof raw.evaluated_at !== "string" ||
    raw.evaluated_at.length === 0 ||
    typeof raw.prev_receipt_sha256 !== "string" ||
    typeof raw.receipt_sha256 !== "string" ||
    typeof raw.signature_b64url !== "string" ||
    raw.signature_b64url.length === 0
  ) {
    return null;
  }
  return raw as unknown as MergeLockReceiptV2;
}
function extractMcpToolPayload(resultObj: Record<string, unknown>): Record<string, unknown> {
  if (isRecord(resultObj.structuredContent)) {
    return resultObj.structuredContent;
  }
  if (Array.isArray(resultObj.content)) {
    for (const item of resultObj.content) {
      if (isRecord(item) && item.type === "text" && typeof item.text === "string") {
        try {
          const parsed = JSON.parse(item.text) as unknown;
          if (isRecord(parsed)) {
            return parsed;
          }
        } catch {
          throw new MergeLockClientError(
            "PROTOCOL_ERROR",
            "MergeLock MCP response contained malformed JSON text content.",
          );
        }
      }
    }
  }
  throw new MergeLockClientError(
    "PROTOCOL_ERROR",
    "MergeLock MCP response did not include structuredContent or text payload.",
  );
}
function matchesExpectedRpcId(obj: Record<string, unknown>, expectedId: string): boolean {
  if (obj.jsonrpc !== "2.0") return false;
  if (obj.id === expectedId) return true;
  if (isRecord(obj.error) && obj.id === null) return true;
  return false;
}
function parseSseDataBlock(block: string, httpStatus: number): Record<string, unknown> | null {
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
  }
  if (dataLines.length === 0) return null;
  const joined = dataLines.join("\n").trim();
  if (!joined || joined === "[DONE]") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(joined) as unknown;
  } catch {
    throw new MergeLockClientError(
      "PROTOCOL_ERROR",
      `Malformed JSON in MergeLock SSE event stream (HTTP ${httpStatus}).`,
      { httpStatus },
    );
  }
  return isRecord(parsed) ? parsed : null;
}
function parseSseJsonRpc(rawSse: string, expectedId: string, httpStatus: number): Record<string, unknown> {
  let sawAnyJson = false;
  for (const block of rawSse.split(/\r?\n\r?\n/)) {
    const parsed = parseSseDataBlock(block, httpStatus);
    if (parsed) {
      sawAnyJson = true;
      if (matchesExpectedRpcId(parsed, expectedId)) return parsed;
    }
  }
  throw new MergeLockClientError(
    "PROTOCOL_ERROR",
    sawAnyJson
      ? "MergeLock SSE stream did not contain a JSON-RPC 2.0 response matching the request ID."
      : `Unexpected empty SSE stream from MergeLock (HTTP ${httpStatus}).`,
    { httpStatus },
  );
}
async function readSseJsonRpcStream(
  response: Response,
  expectedId: string,
  httpStatus: number,
): Promise<Record<string, unknown>> {
  if (!response.body || typeof response.body.getReader !== "function") {
    return parseSseJsonRpc(await response.text(), expectedId, httpStatus);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let sawAnyJson = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (value) buffer += decoder.decode(value, { stream: !done });
      else if (done) buffer += decoder.decode();
      let sepMatch = /\r?\n\r?\n/.exec(buffer);
      while (sepMatch) {
        const block = buffer.slice(0, sepMatch.index);
        buffer = buffer.slice(sepMatch.index + sepMatch[0].length);
        const parsed = parseSseDataBlock(block, httpStatus);
        if (parsed) {
          sawAnyJson = true;
          if (matchesExpectedRpcId(parsed, expectedId)) {
            await reader.cancel().catch(() => undefined);
            return parsed;
          }
        }
        sepMatch = /\r?\n\r?\n/.exec(buffer);
      }
      if (done) {
        if (buffer.trim().length > 0) {
          const parsed = parseSseDataBlock(buffer, httpStatus);
          if (parsed) {
            sawAnyJson = true;
            if (matchesExpectedRpcId(parsed, expectedId)) return parsed;
          }
        }
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  throw new MergeLockClientError(
    "PROTOCOL_ERROR",
    sawAnyJson
      ? "MergeLock SSE stream did not contain a JSON-RPC 2.0 response matching the request ID."
      : `Unexpected empty SSE stream from MergeLock (HTTP ${httpStatus}).`,
    { httpStatus },
  );
}
async function postJsonRpc(params: {
  endpointUrl: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  expectedId: string;
  timeoutMs: number;
  externalSignal?: AbortSignal;
  fetchImpl: typeof fetch;
}): Promise<{ status: number; retryAfterSec?: number; json: Record<string, unknown> }> {
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (params.externalSignal) {
    if (params.externalSignal.aborted) {
      controller.abort();
    } else {
      params.externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  // Start the time budget before initiating the network wait.
  const timer = setTimeout(() => {
    controller.abort();
  }, params.timeoutMs);
  try {
    let response: Response;
    try {
      response = await params.fetchImpl(params.endpointUrl, {
        method: "POST",
        headers: params.headers,
        body: JSON.stringify(params.body),
        redirect: "error",
        signal: controller.signal,
      });
    } catch (err) {
      if (params.externalSignal?.aborted) {
        throw new MergeLockClientError("NETWORK_ERROR", "MergeLock check cancelled by newer request.");
      }
      if (controller.signal.aborted) {
        throw new MergeLockClientError(
          "NETWORK_ERROR",
          `MergeLock request timed out after ${params.timeoutMs}ms.`,
        );
      }
      const detail = err instanceof Error ? err.message : String(err);
      throw new MergeLockClientError(
        "NETWORK_ERROR",
        `Unable to reach MergeLock endpoint (${params.endpointUrl}): ${detail}`,
      );
    }
    const retryHeader = response.headers.get("Retry-After");
    const retryParsed = retryHeader ? Number.parseInt(retryHeader, 10) : Number.NaN;
    const retryAfterSec = Number.isFinite(retryParsed) && retryParsed > 0 ? retryParsed : undefined;
    if (response.status === 401 || response.status === 403) {
      throw new MergeLockClientError(
        "AUTH_ERROR",
        "MergeLock API key was rejected (HTTP " +
          String(response.status) +
          "). Run 'MergeLock: Set Workspace API Key' to connect an active mlk_ key.",
        { httpStatus: response.status },
      );
    }
    if (response.status === 429) {
      const waitHint = retryAfterSec ? ` Retry after ${retryAfterSec}s.` : "";
      throw new MergeLockClientError("RATE_LIMITED", `MergeLock rate limit reached (HTTP 429).${waitHint}`, {
        httpStatus: 429,
        retryAfterSec,
      });
    }
    const contentType = (response.headers.get("Content-Type") ?? "").toLowerCase();
    if (contentType.startsWith("text/event-stream")) {
      try {
        const sseJson = await readSseJsonRpcStream(response, params.expectedId, response.status);
        return { status: response.status, retryAfterSec, json: sseJson };
      } catch (err) {
        if (err instanceof MergeLockClientError) throw err;
        if (params.externalSignal?.aborted) {
          throw new MergeLockClientError("NETWORK_ERROR", "MergeLock check cancelled by newer request.");
        }
        if (controller.signal.aborted) {
          throw new MergeLockClientError(
            "NETWORK_ERROR",
            `MergeLock request timed out after ${params.timeoutMs}ms.`,
          );
        }
        throw new MergeLockClientError(
          "NETWORK_ERROR",
          `SSE stream interrupted: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    let rawText: string;
    try {
      rawText = await response.text();
    } catch (err) {
      if (params.externalSignal?.aborted) {
        throw new MergeLockClientError("NETWORK_ERROR", "MergeLock check cancelled by newer request.");
      }
      if (controller.signal.aborted) {
        throw new MergeLockClientError(
          "NETWORK_ERROR",
          `MergeLock request timed out after ${params.timeoutMs}ms.`,
        );
      }
      throw new MergeLockClientError(
        "NETWORK_ERROR",
        `Response read failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText) as unknown;
    } catch {
      throw new MergeLockClientError(
        "PROTOCOL_ERROR",
        `Unexpected non-JSON response from MergeLock (HTTP ${response.status}).`,
        {
          httpStatus: response.status,
        },
      );
    }
    if (!isRecord(parsedJson) || !matchesExpectedRpcId(parsedJson, params.expectedId)) {
      throw new MergeLockClientError(
        "PROTOCOL_ERROR",
        "MergeLock response was not a valid JSON-RPC 2.0 object matching the request ID.",
        { httpStatus: response.status },
      );
    }
    return { status: response.status, retryAfterSec, json: parsedJson };
  } finally {
    clearTimeout(timer);
    if (params.externalSignal) {
      params.externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}
export async function evaluateDiff(req: EvaluateDiffRequest): Promise<EvaluateDiffResult> {
  const endpointUrl = validateEndpointUrl(req.endpointUrl);
  const apiKey = normalizeApiKey(req.apiKey);
  const fetchImpl = req.fetchImpl ?? fetch;
  const timeoutMs = req.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const requestId = `mlk-ide-${randomUUID()}`;
  const toolArgs: Record<string, unknown> = { diff: req.diff };
  if (typeof req.repoName === "string" && req.repoName.trim().length > 0) {
    toolArgs.repo_name = req.repoName.trim().slice(0, 256);
  }
  if (typeof req.headSha === "string" && req.headSha.trim().length > 0) {
    toolArgs.head_sha = req.headSha.trim().slice(0, 128);
  }
  if (typeof req.prBody === "string" && req.prBody.length > 0) {
    toolArgs.pr_body = req.prBody;
  }
  // MergeLock's hosted clearinghouse endpoint (and any compatible custom endpoint configured via
  // mergelock.endpointUrl) operates as a stateless Streamable HTTP MCP endpoint: each POST /mcp
  // carries MCP-Protocol-Version: 2025-03-26 and invokes tools/call directly without requiring a
  // prior stateful initialize + notifications/initialized + Mcp-Session-Id handshake.
  const sendToolCall = (toolName: string, idSuffix: string) => {
    const callId = `${requestId}-${idSuffix}`;
    return postJsonRpc({
      endpointUrl,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
        Authorization: `Bearer ${apiKey}`,
        "User-Agent": req.userAgent ?? "mergelock-vscode/1.0.1 (vscode)",
      },
      body: { jsonrpc: "2.0", id: callId, method: "tools/call", params: { name: toolName, arguments: toolArgs } },
      expectedId: callId,
      timeoutMs,
      externalSignal: req.signal,
      fetchImpl,
    });
  };
  let { status, retryAfterSec, json } = await sendToolCall(MCP_TOOL_VERIFY_DIFF, "1");
  if (
    isRecord(json.error) &&
    json.error.code === -32602 &&
    typeof json.error.message === "string" &&
    json.error.message.includes(`Unknown tool: ${MCP_TOOL_VERIFY_DIFF}`)
  ) {
    ({ status, retryAfterSec, json } = await sendToolCall(MCP_TOOL_EVALUATE_DIFF_ALIAS, "2"));
  }
  if (isRecord(json.error)) {
    const code = typeof json.error.code === "number" ? json.error.code : 0;
    const message = typeof json.error.message === "string" ? json.error.message : "MergeLock RPC error";
    if (code === -32001) {
      throw new MergeLockClientError(
        "AUTH_ERROR",
        "MergeLock API key is invalid or revoked. Run 'MergeLock: Set Workspace API Key' to update it.",
        { httpStatus: status },
      );
    }
    if (code === -32005) {
      throw new MergeLockClientError("RATE_LIMITED", message, { httpStatus: status, retryAfterSec });
    }
    if (code === -32602 || status === 400) {
      throw new MergeLockClientError("BAD_DIFF", message, { httpStatus: status });
    }
    throw new MergeLockClientError("PROTOCOL_ERROR", message, { httpStatus: status });
  }
  if (status < 200 || status >= 300 || !isRecord(json.result)) {
    throw new MergeLockClientError(
      "PROTOCOL_ERROR",
      `MergeLock returned unexpected HTTP ${status} without a JSON-RPC result.`,
      {
        httpStatus: status,
      },
    );
  }
  const payload = extractMcpToolPayload(json.result);
  if (json.result.isError === true || typeof payload.error === "string") {
    const reason =
      typeof payload.reason === "string"
        ? payload.reason
        : typeof payload.error === "string"
          ? payload.error
          : "MergeLock reported a tool error.";
    throw new MergeLockClientError("BAD_DIFF", reason, { httpStatus: status });
  }
  const checkedAt = new Date().toISOString();
  const isHeld = payload.quota_exceeded === true || payload.verdict === "HELD";
  if (isHeld) {
    const holdReceipt = parseReceiptObject(payload.hold_receipt ?? payload.receipt);
    const plan = typeof payload.plan === "string" ? payload.plan : null;
    const quotaWindow = parseQuotaWindow(payload.quota_window, plan);
    const safeUpgradeUrl = parseSafeHttpsUrl(payload.upgrade_url);
    const vaultUrl = parseSafeHttpsUrl(payload.vault_url);
    const receiptId =
      typeof payload.hold_id === "string"
        ? payload.hold_id
        : typeof payload.receipt_id === "string"
          ? payload.receipt_id
          : (holdReceipt?.receipt_id ?? null);
    const defaultHoldSummary =
      quotaWindow === "lifetime"
        ? "Starter lifetime MergeLock validation allowance reached. This diff was held and not evaluated."
        : "Monthly MergeLock validation allowance reached. This diff was held and not evaluated.";
    return {
      verdict: "HELD", evaluated: false, quotaExceeded: true, consumesQuota: false, docsOnly: false, oversized: false,
      plan, quotaWindow,
      used: typeof payload.used === "number" ? payload.used : null,
      monthlyLimit: typeof payload.monthly_limit === "number" ? payload.monthly_limit : null,
      repoLimit: typeof payload.repo_limit === "number" ? payload.repo_limit : null,
      changedFiles: 0, durationMs: null, findingCount: 0, findings: [],
      reason: typeof payload.reason === "string" ? payload.reason : "quota_exceeded",
      summary: typeof payload.summary === "string" ? payload.summary : defaultHoldSummary,
      upgradeUrl: safeUpgradeUrl, receiptId, vaultUrl,
      attestationLocked: payload.attestation_locked === true || (holdReceipt === null && plan !== "team"),
      receipt: holdReceipt, checkedAt,
    };
  }
  const evaluated = payload.evaluated !== false;
  const docsOnly = payload.docs_only === true;
  const oversized = payload.oversized === true;
  const rawVerdict = typeof payload.verdict === "string" ? payload.verdict : "ACTION_REQUIRED";
  const contradictoryPass = rawVerdict === "PASS" && (oversized || (!evaluated && !docsOnly));
  const verdict: MergeLockVerdict = contradictoryPass
    ? "ACTION_REQUIRED"
    : rawVerdict === "PASS" || rawVerdict === "FAIL" || rawVerdict === "ACTION_REQUIRED"
      ? rawVerdict
      : "ACTION_REQUIRED";
  const findings: MergeLockFinding[] = [];
  if (Array.isArray(payload.findings)) {
    for (const item of payload.findings) {
      const parsed = parseFinding(item);
      if (parsed) findings.push(parsed);
    }
  }
  const receipt = parseReceiptObject(payload.receipt);
  const plan = typeof payload.plan === "string" ? payload.plan : null;
  const quotaWindow = parseQuotaWindow(payload.quota_window, plan);
  const receiptId = typeof payload.receipt_id === "string" ? payload.receipt_id : (receipt?.receipt_id ?? null);
  const normalizedReason =
    typeof payload.reason === "string"
      ? payload.reason
      : contradictoryPass
        ? "Diff was not fully evaluated by MergeLock; stage or commit smaller changes to verify."
        : null;
  return {
    verdict, evaluated, quotaExceeded: false, consumesQuota: payload.consumes_quota === true, docsOnly, oversized,
    plan, quotaWindow,
    used: typeof payload.used === "number" ? payload.used : null,
    monthlyLimit: typeof payload.monthly_limit === "number" ? payload.monthly_limit : null,
    repoLimit: typeof payload.repo_limit === "number" ? payload.repo_limit : null,
    changedFiles: typeof payload.changed_files === "number" ? payload.changed_files : 0,
    durationMs: typeof payload.duration_ms === "number" ? payload.duration_ms : null,
    findingCount: typeof payload.finding_count === "number" ? payload.finding_count : findings.length,
    findings, reason: normalizedReason,
    summary: typeof payload.summary === "string" ? payload.summary : null,
    upgradeUrl: null, receiptId, vaultUrl: parseSafeHttpsUrl(payload.vault_url),
    attestationLocked: payload.attestation_locked === true, receipt, checkedAt,
  };
}
export async function verifyReceiptRemote(req: VerifyReceiptRequest): Promise<VerifyReceiptResult> {
  // Uses the same stateless Streamable HTTP direct tools/call contract as evaluateDiff (see comment above).
  const endpointUrl = validateEndpointUrl(req.endpointUrl);
  const fetchImpl = req.fetchImpl ?? fetch;
  const timeoutMs = req.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const requestId = `mlk-verify-${randomUUID()}`;
  const { status, json } = await postJsonRpc({
    endpointUrl,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
      "User-Agent": req.userAgent ?? "mergelock-vscode/1.0.1 (vscode)",
    },
    body: {
      jsonrpc: "2.0",
      id: requestId,
      method: "tools/call",
      params: { name: MCP_TOOL_VERIFY_RECEIPT, arguments: { receipt: req.receipt } },
    },
    expectedId: requestId,
    timeoutMs,
    fetchImpl,
  });
  if (isRecord(json.error) || !isRecord(json.result) || status < 200 || status >= 300) {
    const msg =
      isRecord(json.error) && typeof json.error.message === "string" ? json.error.message : `HTTP ${status}`;
    throw new MergeLockClientError("PROTOCOL_ERROR", `Receipt verification failed: ${msg}`, {
      httpStatus: status,
    });
  }
  if (json.result.isError === true) {
    let reason = "MergeLock reported a receipt verification tool error.";
    try {
      const errPayload = extractMcpToolPayload(json.result);
      if (typeof errPayload.reason === "string") reason = errPayload.reason;
      else if (typeof errPayload.error === "string") reason = errPayload.error;
    } catch {
      // Keep fallback tool-error reason when error payload is plain text.
      reason = "MergeLock reported a receipt verification tool error.";
    }
    throw new MergeLockClientError("PROTOCOL_ERROR", `Receipt verification failed: ${reason}`, {
      httpStatus: status,
    });
  }
  const payload = extractMcpToolPayload(json.result);
  if (typeof payload.error === "string") {
    throw new MergeLockClientError("PROTOCOL_ERROR", `Receipt verification failed: ${payload.error}`, {
      httpStatus: status,
    });
  }
  return {
    valid: payload.valid === true,
    schema: typeof payload.schema === "string" ? payload.schema : null,
    keyId: typeof payload.key_id === "string" ? payload.key_id : null,
    receiptId: typeof payload.receipt_id === "string" ? payload.receipt_id : null,
    receiptSha256: typeof payload.receipt_sha256 === "string" ? payload.receipt_sha256 : null,
    reason: typeof payload.reason === "string" ? payload.reason : null,
  };
}
