# MergeLock for VS Code, Cursor, Windsurf, and Open VSX Editors

**Agents write the code. MergeLock notarizes the handoff.**

MergeLock is the independent third-party clearinghouse and pre-push integrity gate (`0 LLMs · 0 raw diffs stored`) for teams shipping with coding agents in VS Code, Cursor, Windsurf, VSCodium, and GitHub. Before `git push`, MergeLock evaluates unified Git diffs against deterministic integrity guardrails (weakened or skipped tests, CI workflow bypasses, hollow assertions, permissive SQL row-level security policies, and leaked credentials), surfaces file and line diagnostics in your **Problems** tab, and on Audit Vault issues hash-chained `Ed25519` receipts (`mergelock-receipt.v2` and `mergelock-override-attestation.v1`).

- **0 LLMs**: Independent clearinghouse diff verification with zero generative models in the loop.
- **0 Raw Diffs Stored**: Your unified Git diff is evaluated in ephemeral memory over HTTPS and discarded immediately.
- **Editor `SecretStorage` Credentials**: Your `mlk_` workspace key is stored through the editor's `SecretStorage` API (the editor controls storage and persistence, such as OS keychain on desktop or in-memory storage in restricted environments), never in plaintext `settings.json`.
- **Audit Vault Ed25519 Receipts**: Audit Vault workspaces receive signed `mergelock-receipt.v2` receipts, `in-toto v1` DSSE envelopes, and zero-login `/v/mlv1...` auditor capability links verifiable offline against official MergeLock Ed25519 public keys.

> Scope note: MergeLock attests diff integrity guardrails, policy compliance, and merge/override audit trails; it never modifies customer code and does not claim formal semantic proof of business logic.

## Editor Compatibility

One standard `.vsix` runs unmodified across VS Code (`>= 1.85.0`) and Open VSX-compatible downstream editors, including Cursor, Windsurf, VSCodium, Positron, and Gitpod.

## Quick Start

1. Install the [MergeLock GitHub App](https://github.com/apps/mergelock-by-dvc) and issue a validation-only `mlk_...` workspace key in one click at [mergelock.darkvectorcognition.ai/welcome](https://mergelock.darkvectorcognition.ai/welcome).
2. Click `MergeLock: Connect Key` in the IDE status bar (or run **MergeLock: Set Workspace API Key** from the Command Palette) and paste your `mlk_` key.
3. Run **MergeLock: Check Uncommitted & Staged Diff** (or opt into `mergelock.checkOnSave` in Settings if you want automatic checks on save).
4. Review file and line diagnostics in the **Problems** panel, or click the status bar shield to open the Smoked Obsidian **Integrity Certificate** panel.

## Commands

| Command | Title | Purpose |
| --- | --- | --- |
| `mergelock.checkDiff` | `MergeLock: Check Uncommitted & Staged Diff` | Evaluates staged index changes (`git diff --cached`), unstaged working-tree changes (`git diff`), and untracked non-ignored files. |
| `mergelock.checkBranchDiff` | `MergeLock: Check Branch Diff Against Base` | Evaluates committed branch changes against `mergelock.baseRef` (`git diff <baseRef>...HEAD`). |
| `mergelock.setApiKey` | `MergeLock: Set Workspace API Key` | Saves your `mlk_` Bearer API key via the editor's `SecretStorage` API (storage and persistence are managed by the editor, never `settings.json`). |
| `mergelock.clearApiKey` | `MergeLock: Clear Workspace API Key` | Removes the stored `mlk_` API key from editor `SecretStorage`, cancels any running check, and clears active diagnostics. |
| `mergelock.showCertificate` | `MergeLock: View Latest Integrity Certificate` | Opens the Smoked Obsidian certificate webview with verdict, findings, and Audit Vault receipt status. |
| `mergelock.reportFeedback` | `MergeLock: Report False Positive or Feedback` | Opens the feedback form pre-populated with your latest receipt identifier. |

## Settings

| Setting | Default | Scope | Description |
| --- | --- | --- | --- |
| `mergelock.endpointUrl` | `https://mergelock.darkvectorcognition.ai/mcp` | `machine` | HTTPS endpoint for the MergeLock Remote MCP clearinghouse service. Machine-scoped so untrusted repository settings cannot redirect keys or diffs. Custom endpoints must implement MergeLock's stateless Streamable HTTP direct `tools/call` contract (`MCP-Protocol-Version: 2025-03-26`, no stateful `initialize` / `Mcp-Session-Id` handshake required). |
| `mergelock.baseRef` | `origin/HEAD` | `resource` | Base Git ref used when checking a branch diff (`origin/HEAD`, `origin/main`, etc.). |
| `mergelock.checkOnSave` | `false` | `machine` | Opt-in (user/machine setting only; workspace overrides are ignored): runs a 1500ms-debounced check of the full uncommitted, staged, and untracked working-tree diff when saving test, CI workflow, or SQL files. Each distinct billable diff consumes 1 validation from your plan allowance. |

## Plans & Allowances

- **Open Source & Starter ($0)**: Unlimited public GitHub open-source repositories (`0` validations and `0` repository slots when verified via the GitHub App) + `25` lifetime private validations on `1` private repository (never resets monthly). Includes full deterministic pass/fail findings; `0` signed receipt copies. Documentation-only diffs consume `0` validations.
- **Workspace ($15/mo flat)**: `1,000` monthly validations across up to `10` private GitHub repositories, plus IDE, CLI, and Remote MCP pre-flight checks (`0` repository slots consumed by MCP checks; `0` signed receipt copies).
- **Audit Vault ($99/mo flat)**: `10,000` monthly validations across unlimited repositories, plus signed `Ed25519` receipts (`mergelock-receipt.v2`), `in-toto v1` DSSE envelopes, Forensic Flight Recorder, and zero-login `/v/mlv1...` auditor capability links.
- **Over-quota behavior (`HELD`)**: Above the active validation allowance or repository slot cap, checks return `HELD` with `0` findings without evaluating the diff.

## Privacy & Security

- Diffs are captured locally using `execFile("git", ...)` without shell interpolation, capped at 256,000 bytes (partial captures are marked incomplete rather than certified as complete passes), and disabled for external diff/textconv helpers (`--no-ext-diff --no-textconv`).
- `mergelock.endpointUrl` enforces HTTPS in production and ignores workspace-level overrides so cloned repositories cannot intercept credentials.
- Certificate webviews enforce strict Content Security Policy (`default-src 'none'; style-src 'unsafe-inline'`).

Learn more at [darkvectorcognition.ai/mergelock](https://darkvectorcognition.ai/mergelock/).
