# MergeLock for VS Code, Cursor, Windsurf, and Open VSX Editors

**Catch a deleted test before you push.** Check your own Git changes locally without installing the GitHub App or generating a key.

## Quick Start

1. Open a Git repository in VS Code. Save a change to a test file.
2. Click **MergeLock: Check Locally** in the status bar or run it from the Command Palette.
3. Read the result in the notification and open **Problems** for file and line warnings. Fix the change, save and run again.

Try it in a scratch repository. Save `expect(true).toBe(true);` in `example.test.ts` and run the check. Replace the constant with a real test of the result and rerun.

This command works offline, even with a key configured. It checks staged and unstaged changes separately, plus untracked files Git does not ignore. A staged warning can remain until you stage your correction. It sends no diff, uses no validation allowance and creates no certificate. After switching to local checks, **View Latest Integrity Certificate** can reopen the last connected result as an unwatched snapshot. Separately enabled remote checks on save still run when you save.

The local check looks for deleted test files, removed single-line test declarations (JavaScript or TypeScript, Python and Go), common JavaScript test skips and simple always-true assertions. It uses test file names such as `*.test.ts`, `*.spec.js`, `test_*.py`, `*_test.go` and test directories. It can miss patterns or flag a rename. Multiline comments and quoted examples can also match when the diff omits their surrounding context. It does not run the test suite or enforce merge policy. If results are partial, review omitted changes and rerun with a smaller diff.

## Optional connected checks

For full remote checks, install the [MergeLock GitHub App](https://github.com/apps/mergelock-by-dvc), [create a workspace key](https://mergelock.darkvectorcognition.ai/welcome) and run **MergeLock: Set Workspace API Key**. With a key, **Check Uncommitted & Staged Diff** and **Check Branch Diff Against Base** send the captured diff to your configured service. Open the status bar certificate to inspect a remote result.

- **0 LLMs**: Independent clearinghouse diff verification with zero generative models in the loop.
- **0 Raw Diffs Stored**: Your unified Git diff is evaluated in ephemeral memory over HTTPS and discarded immediately.
- **Editor `SecretStorage` Credentials**: Your `mlk_` workspace key is stored through the editor's `SecretStorage` API (the editor controls storage and persistence, such as OS keychain on desktop or in-memory storage in restricted environments), never in plaintext `settings.json`.
- **Audit Vault Ed25519 Receipts**: Audit Vault workspaces receive signed `mergelock-receipt.v2` receipts, `in-toto v1` DSSE envelopes, and zero-login `/v/mlv1...` auditor capability links verifiable offline against official MergeLock Ed25519 public keys.

> Scope note: MergeLock attests diff integrity guardrails, policy compliance, and merge/override audit trails; it never modifies customer code and does not claim formal semantic proof of business logic.

## Editor Compatibility

One standard `.vsix` runs unmodified across VS Code (`>= 1.85.0`) and Open VSX-compatible downstream editors, including Cursor, Windsurf, VSCodium, Positron, and Gitpod.

## Commands

| Command | Title | Purpose |
| --- | --- | --- |
| `mergelock.checkLocal` | `MergeLock: Check Locally` | Checks saved test changes locally, even with a stored key. |
| `mergelock.checkDiff` | `MergeLock: Check Uncommitted & Staged Diff` | Runs locally without a key. With a key, evaluates staged index changes (`git diff --cached`), unstaged working-tree changes (`git diff`), and untracked non-ignored files. |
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

## Connected Plans & Allowances

- **Open Source & Starter ($0)**: Unlimited public GitHub open-source repositories (`0` validations and `0` repository slots when verified via the GitHub App) + `25` lifetime private validations on `1` private repository (never resets monthly). Includes full deterministic pass/fail findings; `0` signed receipt copies. Documentation-only diffs consume `0` validations.
- **Workspace ($15/mo flat)**: `1,000` monthly validations across up to `10` private GitHub repositories, plus IDE, CLI, and Remote MCP pre-flight checks (`0` repository slots consumed by MCP checks; `0` signed receipt copies).
- **Audit Vault ($99/mo flat)**: `10,000` monthly validations across unlimited repositories, plus signed `Ed25519` receipts (`mergelock-receipt.v2`), `in-toto v1` DSSE envelopes, Forensic Flight Recorder, and zero-login `/v/mlv1...` auditor capability links.
- **Over-quota behavior (`HELD`)**: Above the active validation allowance or repository slot cap, checks return `HELD` with `0` findings without evaluating the diff.

## Privacy & Security

- Diffs are captured locally using `execFile("git", ...)` without shell interpolation, capped at 256,000 bytes (partial captures are marked incomplete rather than certified as complete passes), and disabled for external diff/textconv helpers (`--no-ext-diff --no-textconv`).
- `mergelock.endpointUrl` enforces HTTPS in production and ignores workspace-level overrides so cloned repositories cannot intercept credentials.
- Certificate webviews enforce strict Content Security Policy (`default-src 'none'; style-src 'unsafe-inline'`).

Learn more at [darkvectorcognition.ai/mergelock](https://darkvectorcognition.ai/mergelock/).
