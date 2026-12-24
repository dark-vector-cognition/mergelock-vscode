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

// Keep visible comment and string context on the new side of one hunk.
// Missing context outside the diff is why source warnings are advisory.
class HunkText {
  private end = "";

  executable(line: string): string {
    let text = "";
    for (let i = 0; i < line.length; i++) {
      const ch = line.charAt(i);
      if (this.end) {
        if (this.end !== "*/" && ch === "\\") i++;
        else if (line.startsWith(this.end, i)) {
          i += this.end.length - 1;
          this.end = "";
        }
      } else if (ch === "#" || line.startsWith("//", i)) {
        break;
      } else if (line.startsWith("/*", i)) {
        this.end = "*/";
        i++;
        text += " ";
      } else if (ch === "'" || ch === '"' || ch === "\x60") {
        this.end = ch;
        text += " ";
      } else {
        text += ch;
      }
    }
    if (this.end === "'" || this.end === '"') this.end = "";
    return text.trimStart();
  }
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
  let source = new HunkText();
  const removed = new Map<string, number>();
  const added = new Set<string>();

  function warn(ruleId: string, line: number, message: string) {
    if (findings.length >= 100) { partial = true; return; }
    if (file) findings.push({ file, line: Math.max(1, line), ruleId, message, severity: "warn" });
  }
  function finish() {
    for (const [name, line] of removed) {
      if (!added.has(name)) warn("LOCAL_TEST_REMOVED", line, "Possible test removal. Check that its coverage was preserved.");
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
    if (hunk) { source = new HunkText(); inHunk = true; nextLine = Number(hunk[1]); continue; }
    if (!file || !inHunk) continue;
    if (line.startsWith(" ")) { source.executable(line.slice(1)); nextLine++; continue; }
    if (line[0] !== "-" && line[0] !== "+") continue;
    const code = line.slice(1).trimStart();
    const name = declaration(code);
    if (line[0] === "-") {
      if (name) removed.set(name, nextLine);
      continue;
    }
    const assertion = source.executable(code);
    if (name && assertion) added.add(name);
    if (/^(?:it|test|describe)\.skip\s*\(/.test(assertion)) {
      warn("LOCAL_TEST_SKIPPED", nextLine, "Possible skipped test. Restore it or explain why it is disabled.");
    }
    if (!/^(?:\/\/|#|\*)/.test(code) &&
      (/\bexpect\(\s*true\s*\)\.(?:toBe|toEqual)\(\s*true\s*\)/.test(assertion) ||
       /\bassert(?:\.ok)?\(\s*true\s*\)/.test(assertion) ||
       /^assert\s+True\s*(?:$|,)/.test(assertion))) {
      warn("LOCAL_CONSTANT_ASSERTION", nextLine, "Possible always-true assertion. Check that the test asserts the actual result.");
    }
    nextLine++;
  }
  finish();
  return { findings, files: files.size, partial };
}
