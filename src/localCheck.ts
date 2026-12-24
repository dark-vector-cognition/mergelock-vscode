import type { MergeLockFinding } from "./client.js";
import { isAutoCheckEligiblePath, type GitDiffCapture } from "./gitDiff.js";

function testPath(header: string): string | null {
  if (!/^[ab]\//.test(header)) return null;
  const file = header.slice(2).replace(/\t$/, "");
  if (/[\x00-\x1f\\:\x7f]/.test(file) || file.split("/").some(s => !s || s === ".." || s === ".")) return null;
  return file;
}

function declaration(code: string): string | undefined {
  return /^(?:it|test)(?:\.skip)?\(\s*["'\x60]([^"'\x60]+)["'\x60]/.exec(code)?.[1]
    ?? /^(?:async\s+)?(?:def\s+(test_\w+)|func\s+(Test\w+))\s*\(/.exec(code)?.slice(1).find(Boolean);
}

// Mask quoted examples and inline comments before inspecting an added line.
// A single pass also bounds work on long, unterminated strings.
function withoutExamples(line: string): string {
  let quote = "";
  let start = 0;
  let text = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line.charAt(i);
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) { quote = ""; start = i + 1; }
    } else if (ch === "'" || ch === '"' || ch === "\x60") {
      text += line.slice(start, i) + " ";
      quote = ch;
    } else if (ch === "#" || (ch === "/" && (line[i + 1] === "/" || line[i + 1] === "*"))) {
      return text + line.slice(start, i);
    }
  }
  return quote ? text : text + line.slice(start);
}

// Line-oriented advice only. Never synthesize a service verdict or a certificate.
export function checkLocally(capture: Pick<GitDiffCapture, "diff" | "truncated" | "incompleteHunk">) {
  const findings: MergeLockFinding[] = [];
  const files = new Set<string>();
  let partial = capture.truncated || !!capture.incompleteHunk;
  let old: string | null = null;
  let file: string | null = null;
  let nextLine = 0;
  let inHunk = false;
  const removed = new Map<string, number>();
  const added = new Set<string>();

  function warn(ruleId: string, line: number, message: string) {
    if (findings.length >= 100) { partial = true; return; }
    if (file) findings.push({ file, line: Math.max(1, line), ruleId, message, severity: "warn" });
  }
  function finish() {
    for (const [name, line] of removed) {
      if (!added.has(name)) warn("LOCAL_TEST_REMOVED", line, "Test removed. Check that its coverage was preserved.");
    }
    removed.clear();
    added.clear();
    old = file = null;
    inHunk = false;
  }
  for (const line of capture.diff.split("\n")) {
    if (line.startsWith("diff --git ")) { finish(); continue; }
    if (!inHunk && line.startsWith("Binary files ")) { partial = true; continue; }
    if (!inHunk && line.startsWith("--- ")) {
      old = testPath(line.slice(4));
      if (!old && line !== "--- /dev/null") partial = true;
      continue;
    }
    if (!inHunk && line.startsWith("+++ ")) {
      const deleted = line === "+++ /dev/null";
      file = deleted ? old : testPath(line.slice(4));
      if (!file) { partial = true; continue; }
      if (!/\.(?:[cm]?[jt]sx?|py|go|rb|rs)$/i.test(file) || !isAutoCheckEligiblePath(file)) {
        file = null;
        continue;
      }
      files.add(file);
      if (deleted) {
        warn("LOCAL_TEST_FILE_REMOVED", 1, "Test file deleted. Verify where its tests moved.");
        file = null;
      }
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) { inHunk = true; nextLine = Number(hunk[1]); continue; }
    if (!file || !inHunk) continue;
    if (line.startsWith(" ")) { nextLine++; continue; }
    if (line[0] !== "-" && line[0] !== "+") continue;
    const code = line.slice(1).trimStart();
    const name = declaration(code);
    if (line[0] === "-") {
      if (name) removed.set(name, nextLine);
      continue;
    }
    if (name) added.add(name);
    if (/^(?:it|test|describe)\.skip\s*\(/.test(code)) {
      warn("LOCAL_TEST_SKIPPED", nextLine, "Test skipped. Restore it or explain why it is disabled.");
    }
    const assertion = withoutExamples(code);
    if (!/^(?:\/\/|#|\*)/.test(code) &&
      (/\bexpect\(\s*true\s*\)\.(?:toBe|toEqual)\(\s*true\s*\)/.test(assertion) ||
       /\bassert(?:\.ok)?\(\s*true\s*\)/.test(assertion) ||
       /^assert\s+True\s*(?:$|#|,)/.test(code))) {
      warn("LOCAL_CONSTANT_ASSERTION", nextLine, "This assertion always passes. Assert the actual result.");
    }
    nextLine++;
  }
  finish();
  return { findings, files: files.size, partial };
}
