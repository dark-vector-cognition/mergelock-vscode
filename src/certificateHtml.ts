import type { EvaluateDiffResult, MergeLockFinding } from "./client.js";

export const VERIFY_RECEIPT_ONLINE_URL = "https://darkvectorcognition.ai/mergelock/#verify";
export const DEFAULT_UPGRADE_PRO_URL = "https://mergelock.darkvectorcognition.ai/buy?plan=pro";
export const DEFAULT_UPGRADE_TEAM_URL = "https://mergelock.darkvectorcognition.ai/buy?plan=team";
export const DEFAULT_WELCOME_URL = "https://mergelock.darkvectorcognition.ai/welcome";
export const FEEDBACK_BASE_URL = "https://mergelock.darkvectorcognition.ai/feedback";

export interface CertificateViewInput {
  result: EvaluateDiffResult;
  scopeLabel: string;
  repoName: string;
  checkMode?: "working-tree" | "branch";
  truncatedLocalDiff?: boolean;
  partialReasons?: readonly string[];
  stale?: boolean;
  freshnessUntracked?: boolean;
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function stripForbiddenDashes(input: string): string {
  return input.replace(/[\u2013\u2014]/g, "-");
}

function safeText(input: string): string {
  return escapeHtml(stripForbiddenDashes(input));
}

export function buildFeedbackUrl(receiptId?: string | null): string {
  if (typeof receiptId === "string" && receiptId.trim().length > 0) {
    return `${FEEDBACK_BASE_URL}?rcpt=${encodeURIComponent(receiptId.trim())}`;
  }
  return FEEDBACK_BASE_URL;
}

function safeHttpsHref(candidate: string | null | undefined, fallbackHttpsUrl: string): string {
  if (typeof candidate === "string" && candidate.trim().length > 0) {
    try {
      const parsed = new URL(candidate.trim());
      if (parsed.protocol === "https:") {
        return escapeHtml(parsed.toString());
      }
    } catch {
      return escapeHtml(fallbackHttpsUrl);
    }
  }
  return escapeHtml(fallbackHttpsUrl);
}

function badgeSpec(verdict: EvaluateDiffResult["verdict"], hasSignedReceipt: boolean): {
  label: string;
  toneClass: "tone-green" | "tone-red" | "tone-amber";
  headline: string;
} {
  switch (verdict) {
    case "PASS":
      return {
        label: "VERIFIED",
        toneClass: "tone-green",
        headline: hasSignedReceipt
          ? "Integrity check passed with cryptographic Ed25519 attestation."
          : "Deterministic integrity check passed (0 findings).",
      };
    case "FAIL":
      return {
        label: "BLOCKED",
        toneClass: "tone-red",
        headline: "Pre-push integrity shield blocked one or more diff findings.",
      };
    case "HELD":
      return {
        label: "HELD",
        toneClass: "tone-amber",
        headline: "Diff held at plan allowance boundary (not evaluated, 0 findings revealed).",
      };
    case "ACTION_REQUIRED":
      return {
        label: "ACTION REQUIRED",
        toneClass: "tone-amber",
        headline: "MergeLock requires attention before certifying this diff.",
      };
  }
}

function renderFindingsSection(
  result: EvaluateDiffResult,
  findings: readonly MergeLockFinding[]
): string {
  if (result.verdict === "HELD") {
    const holdDetail =
      result.summary ??
      "Your monthly validation allowance or repository slot limit has been reached. Held diffs are never evaluated and emit zero findings.";
    return `<section class="panel"><div class="section-head"><h2>Hold Status</h2><span class="mono-pill">0 FINDINGS EVALUATED</span></div><p class="muted-copy">${safeText(holdDetail)}</p></section>`;
  }

  if (findings.length === 0) {
    const cleanPassCopy =
      "No weakened tests, hollow assertions, workflow bypasses, permissive SQL policies, or leaked secrets were detected in the inspected unified diff.";
    const fallbackNote =
      result.verdict === "PASS" ? cleanPassCopy : "MergeLock requires attention before certifying this diff.";
    return `<section class="panel"><div class="section-head"><h2>Integrity Findings</h2><span class="mono-pill">0 FINDINGS</span></div><p class="muted-copy">${safeText(result.reason ?? fallbackNote)}</p></section>`;
  }

  const rows = findings
    .map((f) => {
      const sevLabel = f.severity === "block" ? "BLOCK" : "WARN";
      const sevClass = f.severity === "block" ? "sev-block" : "sev-warn";
      return `<tr><td><span class="sev-pill ${sevClass}">${sevLabel}</span></td><td class="mono-cell">${safeText(f.ruleId)}</td><td class="mono-cell">${safeText(`${f.file}:${f.line}`)}</td><td>${safeText(f.message)}</td></tr>`;
    })
    .join("\n");

  return `<section class="panel"><div class="section-head"><h2>Integrity Findings</h2><span class="mono-pill">${findings.length} ${findings.length === 1 ? "FINDING" : "FINDINGS"}</span></div><div class="table-wrap"><table><thead><tr><th>Severity</th><th>Rule</th><th>Location</th><th>Detail</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
}

export function renderCertificateHtml(input: CertificateViewInput): string {
  const { result } = input;
  const receipt = result.receipt;
  const badge = badgeSpec(result.verdict, receipt !== null);
  const receiptId = result.receiptId ?? receipt?.receipt_id ?? null;
  const timestamp = receipt?.evaluated_at ?? result.checkedAt;
  const feedbackHref = safeHttpsHref(buildFeedbackUrl(receiptId), FEEDBACK_BASE_URL);
  const verifyHref = safeHttpsHref(VERIFY_RECEIPT_ONLINE_URL, VERIFY_RECEIPT_ONLINE_URL);
  const isTeamPlan = result.plan === "team" || result.plan === "audit_vault";
  const isProPlan = result.plan === "pro" || result.plan === "workspace";
  const fallbackUpgradeUrl = isTeamPlan
    ? DEFAULT_WELCOME_URL
    : isProPlan
      ? DEFAULT_UPGRADE_TEAM_URL
      : DEFAULT_UPGRADE_PRO_URL;
  const upgradeHref = safeHttpsHref(result.upgradeUrl, fallbackUpgradeUrl);
  const upgradeLabel = isTeamPlan
    ? "Manage Audit Vault Subscription"
    : isProPlan
      ? "Upgrade to Audit Vault ($99/mo)"
      : "Upgrade to Workspace ($15/mo)";
  const vaultHref = safeHttpsHref(result.vaultUrl, DEFAULT_UPGRADE_TEAM_URL);

  let quotaText = "Not reported";
  if (result.docsOnly) {
    quotaText = "0 quota used (docs-only)";
  } else if (result.used !== null && result.monthlyLimit !== null) {
    const planLabel = result.plan ? result.plan.toUpperCase() : "PLAN";
    const windowLabel = result.quotaWindow === "lifetime" ? "lifetime" : "monthly";
    quotaText = `${planLabel} · ${result.used}/${result.monthlyLimit} ${windowLabel}`;
  } else if (result.plan) {
    quotaText = result.plan.toUpperCase();
  }

  const receiptJsonBlock = receipt
    ? escapeHtml(
        JSON.stringify(receipt, null, 2)
          .replace(/\u2013/g, "\\u2013")
          .replace(/\u2014/g, "\\u2014")
      )
    : escapeHtml(
        JSON.stringify(
          {
            schema: "mergelock-receipt.v2",
            status: result.attestationLocked ? "audit_vault_required" : "unavailable",
            receipt_id: receiptId,
            verdict: result.verdict,
          },
          null,
          2
        )
      );

  const receiptSection = receipt
    ? `<section class="panel"><div class="section-head"><h2>Signed Cryptographic Receipt (mergelock-receipt.v2)</h2><span class="mono-pill">ED25519 · HASH-CHAINED</span></div><pre><code>${receiptJsonBlock}</code></pre></section>`
    : result.attestationLocked
      ? `<section class="panel"><div class="section-head"><h2>Audit Vault Attestation Seal</h2><span class="mono-pill">AUDIT VAULT ($99/MO)</span></div><p class="muted-copy">Starter and Workspace include deterministic diff findings. Signed Ed25519 receipt copies, in-toto v1 DSSE envelopes, and shareable /v/mlv1... auditor capability links unlock on Audit Vault ($99/mo)${receiptId ? ` for record ${safeText(receiptId)}` : ""}.</p><div class="actions"><a class="btn btn-primary" href="${vaultHref}" target="_blank" rel="noopener noreferrer">Unlock Audit Vault ($99/mo)</a></div></section>`
      : `<section class="panel"><div class="section-head"><h2>Signed Cryptographic Receipt (mergelock-receipt.v2)</h2><span class="mono-pill">UNAVAILABLE</span></div><pre><code>${receiptJsonBlock}</code></pre></section>`;

  const partialDetail =
    input.partialReasons && input.partialReasons.length > 0
      ? input.partialReasons.join(" ")
      : "Local diff was only partially captured before transmission.";
  const recheckCommandLabel =
    input.checkMode === "branch"
      ? "MergeLock: Check Branch Diff Against Base"
      : "MergeLock: Check Uncommitted &amp; Staged Diff";
  const staleBanner = input.stale
    ? `<div class="notice-banner">Workspace files or Git state changed after this check ran. Run ${recheckCommandLabel} to verify current changes.</div>`
    : input.freshnessUntracked
      ? `<div class="notice-banner">Live workspace or Git ref watching is unavailable for this repository layout. Re-run ${recheckCommandLabel} before pushing to verify current changes.</div>`
      : "";
  const truncationBanner = input.truncatedLocalDiff
    ? `${staleBanner}<div class="notice-banner">${safeText(partialDetail)} Omitted paths or trailing changes were not inspected, so this partial check cannot be certified as a complete pass.</div>`
    : staleBanner;

  const upgradeCta =
    result.verdict === "HELD"
      ? `<a class="btn btn-primary" href="${upgradeHref}" target="_blank" rel="noopener noreferrer">${upgradeLabel}</a>`
      : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';" />
  <title>MergeLock Integrity Certificate</title>
  <style>
    :root { color-scheme: dark; --canvas: #07080a; --ink: #eceef2; --muted: #9fa4b0; --shell: #101217; --tray: #0b0c10; --edge: rgba(255, 255, 255, 0.14); --line: rgba(255, 255, 255, 0.09); --pearl: #e8eaef; --pearl-ink: #0b0c0f; --green: #76ba90; --green-soft: rgba(118, 186, 144, 0.13); --red: #ff736b; --red-soft: rgba(255, 115, 107, 0.14); --amber: #d4a762; --amber-soft: rgba(212, 167, 98, 0.14); --sans: "Space Grotesk", -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", system-ui, sans-serif; --mono: "JetBrains Mono", "SF Mono", Menlo, Consolas, ui-monospace, monospace; }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 28px 24px 48px; background-color: var(--canvas); color: var(--ink); font-family: var(--sans); line-height: 1.55; -webkit-font-smoothing: antialiased; }
    .container { max-width: 920px; margin: 0 auto; display: flex; flex-direction: column; gap: 18px; }
    .hero { background: linear-gradient(160deg, rgba(255, 255, 255, 0.05) 0%, rgba(16, 18, 23, 0.94) 42%); border: 1px solid var(--edge); box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.2), 0 22px 48px -24px rgba(0, 0, 0, 0.85); border-radius: 20px; padding: 24px; }
    .hero-top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
    .brand { display: inline-flex; align-items: center; gap: 10px; font-family: var(--mono); font-size: 12px; letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); }
    .brand-mark { color: var(--ink); font-weight: 700; }
    .privacy-pill { display: inline-flex; align-items: center; padding: 5px 12px; border-radius: 980px; border: 1px solid var(--edge); background: var(--tray); font-family: var(--mono); font-size: 11px; letter-spacing: 0.04em; color: var(--ink); }
    .verdict-row { display: flex; flex-wrap: wrap; align-items: center; gap: 14px; margin-bottom: 8px; }
    .verdict-badge { display: inline-flex; align-items: center; padding: 6px 14px; border-radius: 980px; font-family: var(--mono); font-size: 12px; font-weight: 700; letter-spacing: 0.08em; }
    .tone-green { color: var(--green); background: var(--green-soft); border: 1px solid rgba(118, 186, 144, 0.36); }
    .tone-red { color: var(--red); background: var(--red-soft); border: 1px solid rgba(255, 115, 107, 0.38); }
    .tone-amber { color: var(--amber); background: var(--amber-soft); border: 1px solid rgba(212, 167, 98, 0.38); }
    h1 { margin: 0; font-size: 21px; font-weight: 700; letter-spacing: -0.02em; color: var(--ink); }
    .headline-sub { margin: 4px 0 18px; color: var(--muted); font-size: 14px; }
    .meta-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(185px, 1fr)); gap: 10px; }
    .meta-card { background: var(--tray); border: 1px solid var(--line); border-radius: 12px; padding: 10px 12px; }
    .meta-label { display: block; font-family: var(--mono); font-size: 10px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); margin-bottom: 3px; }
    .meta-val { font-family: var(--mono); font-size: 12px; color: var(--ink); word-break: break-all; }
    .actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 18px; }
    .btn { display: inline-flex; align-items: center; justify-content: center; padding: 9px 18px; border-radius: 980px; font-size: 13px; font-weight: 600; text-decoration: none; border: 1px solid var(--edge); background: var(--shell); color: var(--ink); }
    .btn:hover { border-color: rgba(255, 255, 255, 0.34); background: #181b22; }
    .btn-primary { background: var(--pearl); color: var(--pearl-ink); border-color: #ffffff; }
    .btn-primary:hover { background: #ffffff; color: var(--pearl-ink); }
    .notice-banner { background: var(--amber-soft); border: 1px solid rgba(212, 167, 98, 0.36); color: var(--amber); border-radius: 12px; padding: 10px 14px; font-size: 13px; }
    .panel { background: var(--shell); border: 1px solid var(--edge); border-radius: 18px; padding: 20px 22px; }
    .section-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 12px; }
    h2 { margin: 0; font-size: 15px; font-weight: 700; letter-spacing: -0.01em; }
    .mono-pill { font-family: var(--mono); font-size: 11px; letter-spacing: 0.06em; color: var(--muted); padding: 3px 9px; border-radius: 980px; background: var(--tray); border: 1px solid var(--line); }
    .muted-copy { margin: 0; color: var(--muted); font-size: 13.5px; }
    .table-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th { text-align: left; font-family: var(--mono); font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); padding: 8px 10px; border-bottom: 1px solid var(--line); }
    td { padding: 10px; border-bottom: 1px solid var(--line); vertical-align: top; }
    tr:last-child td { border-bottom: none; }
    .mono-cell { font-family: var(--mono); font-size: 12px; white-space: nowrap; }
    .sev-pill { display: inline-block; padding: 2px 8px; border-radius: 980px; font-family: var(--mono); font-size: 10.5px; font-weight: 700; letter-spacing: 0.06em; }
    .sev-block { color: var(--red); background: var(--red-soft); border: 1px solid rgba(255, 115, 107, 0.34); }
    .sev-warn { color: var(--amber); background: var(--amber-soft); border: 1px solid rgba(212, 167, 98, 0.34); }
    pre { margin: 0; padding: 14px 16px; background: var(--tray); border: 1px solid var(--line); border-radius: 12px; overflow-x: auto; font-family: var(--mono); font-size: 12px; line-height: 1.5; color: var(--ink); }
  </style>
</head>
<body>
  <main class="container">
    ${truncationBanner}
    <header class="hero">
      <div class="hero-top"><div class="brand"><span class="brand-mark">[ :: ]</span><span>MergeLock Clearinghouse Certificate</span></div><span class="privacy-pill">0 LLMs · 0 raw diffs stored</span></div>
      <div class="verdict-row"><span class="verdict-badge ${badge.toneClass}">${badge.label}</span><h1>${safeText(input.repoName)} · ${safeText(input.scopeLabel)}</h1></div>
      <p class="headline-sub">${safeText(badge.headline)}</p>
      <div class="meta-grid">
        <div class="meta-card"><span class="meta-label">Timestamp (UTC)</span><span class="meta-val">${safeText(timestamp)}</span></div>
        <div class="meta-card"><span class="meta-label">Receipt ID</span><span class="meta-val">${safeText(receiptId ?? "Pending")}</span></div>
        <div class="meta-card"><span class="meta-label">Signing Key ID</span><span class="meta-val">${safeText(receipt?.key_id ?? (result.attestationLocked ? "Audit Vault Required" : "None (not signed)"))}</span></div>
        <div class="meta-card"><span class="meta-label">Changed Files / Quota</span><span class="meta-val">${result.changedFiles} files · ${safeText(quotaText)}</span></div>
      </div>
      <div class="actions">${upgradeCta}<a class="btn" href="${verifyHref}" target="_blank" rel="noopener noreferrer">Verify Receipt Online</a><a class="btn" href="${feedbackHref}" target="_blank" rel="noopener noreferrer">Report False Positive / Feedback</a></div>
    </header>
    ${renderFindingsSection(result, result.findings)}
    ${receiptSection}
  </main>
</body>
</html>`;
}
