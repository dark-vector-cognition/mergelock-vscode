# First check

## src/localCheck.ts
tests: tests/extension.test.mjs
- A local check never requests a key, calls a remote evaluator, or issues a certificate, even with a stored key.
- Missing, unsafe, binary or truncated input cannot establish a full pass.
- Only supported test paths get warnings. Escaping paths never receive diagnostics.
- A removed test, skipped test or constant assertion in a supported change produces actionable feedback.

## src/extension.ts
tests: tests/extension.test.mjs
- With no key, the status bar and manual working tree check run locally.
- Explicit local checks never send the diff. Clearing or correcting findings removes stale diagnostics.
- Remote automatic checks require both the saved key and user consent.
