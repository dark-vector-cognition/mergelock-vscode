# Local checks

## src/localCheck.ts
tests: tests/extension.test.mjs
- Only supported test paths yield local warnings. Unsafe paths never produce diagnostics.
- A local warning identifies a pattern in a diff, never proof of execution or intent. An incomplete hunk cannot establish a full pass.
- Ignore examples inside visible comments and strings. The surrounding source may be missing, so describe even apparent executable matches as possibilities.
- Retain file and line evidence for common test removals, skips and constant assertions, including inline executable tests.

## src/extension.ts
tests: tests/extension.test.mjs
- With no key, the status bar and manual working tree check run locally.
- Explicit local checks never prompt, send a diff, or issue a certificate, including with a stored key.
- Corrected changes clear stale diagnostics. A prior connected result can only be reopened as a historical snapshot after a local check.
- Remote automatic checks require both the saved key and user consent.
