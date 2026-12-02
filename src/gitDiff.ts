import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export const MAX_DIFF_BYTES = 256_000;
const EXEC_MAX_BUFFER_BYTES = 1_048_576;

const SAFE_BASE_REF_RE = /^[A-Za-z0-9._/-]{1,200}$/;

const TEST_CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
  ".py",
  ".go",
  ".rs",
  ".rb",
  ".java",
  ".kt",
  ".cs",
  ".php",
]);

const TEST_DIR_SEGMENTS = new Set(["test", "tests", "__tests__", "spec", "specs", "e2e"]);

export type ExecFileFn = typeof execFile;

export interface GitDiffCapture {
  diff: string;
  byteLength: number;
  truncated: boolean;
  incompleteHunk?: boolean;
  partialReasons: string[];
  headSha: string | null;
  repoName: string;
  usedUnbornFallback: boolean;
}
export class GitDiffError extends Error {
  readonly code: "INVALID_REF" | "GIT_FAILED";
  constructor(code: "INVALID_REF" | "GIT_FAILED", message: string) {
    super(message);
    this.name = "GitDiffError";
    this.code = code;
  }
}
export function validateBaseRef(rawRef: string): string {
  if (typeof rawRef !== "string") {
    throw new GitDiffError("INVALID_REF", "Base Git reference must be a non-empty string.");
  }
  const trimmed = rawRef.trim();
  if (trimmed.length === 0) {
    throw new GitDiffError("INVALID_REF", "Base Git reference cannot be empty.");
  }
  if (trimmed.startsWith("-")) {
    throw new GitDiffError("INVALID_REF", "Base Git reference cannot start with '-' (option flags are rejected).");
  }
  if (
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".") ||
    trimmed.endsWith(".lock") ||
    trimmed.includes("..") ||
    trimmed.includes("//") ||
    trimmed.includes("@{") ||
    !SAFE_BASE_REF_RE.test(trimmed)
  ) {
    throw new GitDiffError(
      "INVALID_REF",
      `Invalid Git base reference '${trimmed}'. Use a clean branch, tag, or remote ref such as origin/HEAD or origin/main.`,
    );
  }
  return trimmed;
}
export function isAutoCheckEligiblePath(filePath: string, nativeFsPath = false): boolean {
  if (typeof filePath !== "string" || filePath.length === 0) {
    return false;
  }
  const normalized = (
    nativeFsPath && process.platform !== "win32" ? filePath : filePath.replace(/\\/g, "/")
  ).toLowerCase();
  const base = path.posix.basename(normalized);
  const ext = path.posix.extname(base);
  if (ext === ".sql") {
    return true;
  }
  if (base === ".mergelock.json" || base === ".gitlab-ci.yml") {
    return true;
  }
  if (
    (normalized.includes("/.github/workflows/") || normalized.startsWith(".github/workflows/")) &&
    (ext === ".yml" || ext === ".yaml")
  ) {
    return true;
  }
  if (
    (normalized.includes("/.circleci/") || normalized.startsWith(".circleci/")) &&
    (ext === ".yml" || ext === ".yaml")
  ) {
    return true;
  }
  if (!TEST_CODE_EXTENSIONS.has(ext)) {
    return false;
  }
  const stem = base.slice(0, base.length - ext.length);
  if (
    stem.endsWith(".test") ||
    stem.endsWith(".spec") ||
    stem.endsWith("_test") ||
    stem.endsWith("_spec") ||
    stem.startsWith("test_")
  ) {
    return true;
  }
  const segments = normalized.split("/");
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (seg && TEST_DIR_SEGMENTS.has(seg)) {
      return true;
    }
  }
  return false;
}
export function parseRepoSlugFromRemote(remoteUrl: string, fallbackDirName: string): string {
  const trimmed = remoteUrl.trim();
  if (trimmed.length > 0) {
    let candidatePath = "";
    if (trimmed.includes("://")) {
      try {
        const parsed = new URL(trimmed);
        candidatePath = parsed.pathname.replace(/^\/+/, "");
      } catch {
        candidatePath = "";
      }
    } else {
      const colonIdx = trimmed.indexOf(":");
      const atIdx = trimmed.indexOf("@");
      if (colonIdx > 0 && (atIdx < 0 || atIdx < colonIdx)) {
        candidatePath = trimmed.slice(colonIdx + 1).replace(/^\/+/, "");
      }
    }
    if (candidatePath.endsWith(".git")) {
      candidatePath = candidatePath.slice(0, -4);
    }
    candidatePath = candidatePath.replace(/\/+$/, "");
    const parts = candidatePath.split("/").filter((part) => part.length > 0);
    if (parts.length >= 2) {
      const owner = parts[parts.length - 2] ?? "";
      const repo = parts[parts.length - 1] ?? "";
      if (/^[A-Za-z0-9._-]+$/.test(owner) && /^[A-Za-z0-9._-]+$/.test(repo)) {
        return `${owner}/${repo}`.slice(0, 256);
      }
    }
  }
  const cleanFallback = fallbackDirName.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^-+|-+$/g, "");
  return `local/${cleanFallback || "workspace"}`.slice(0, 256);
}

function safeUtf8SliceLength(buf: Buffer, maxBytes: number): number {
  if (buf.byteLength <= maxBytes) {
    return buf.byteLength;
  }
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end--;
  }
  if (end > 0) {
    const lead = buf[end]!;
    let seqLen = 1;
    if ((lead & 0xe0) === 0xc0) seqLen = 2;
    else if ((lead & 0xf0) === 0xe0) seqLen = 3;
    else if ((lead & 0xf8) === 0xf0) seqLen = 4;
    if (end + seqLen > maxBytes) {
      return end;
    }
  }
  return maxBytes;
}
export function capDiffBuffer(
  raw: Buffer,
  maxBytes: number = MAX_DIFF_BYTES,
): { diff: string; byteLength: number; truncated: boolean; incompleteHunk: boolean } {
  if (raw.byteLength <= maxBytes) {
    const diff = raw.toString("utf8");
    const byteLength = Buffer.byteLength(diff, "utf8");
    if (byteLength <= maxBytes) {
      return { diff, byteLength, truncated: false, incompleteHunk: false };
    }
  }
  // Re-encode decoded UTF-8 prefix so invalid-UTF-8 U+FFFD expansion cannot exceed maxBytes.
  const utf8Candidate = Buffer.from(raw.subarray(0, safeUtf8SliceLength(raw, maxBytes)).toString("utf8"), "utf8");
  const safeEnd = safeUtf8SliceLength(utf8Candidate, maxBytes);
  const textPrefix = utf8Candidate.subarray(0, safeEnd).toString("utf8");
  // Prefer truncating at the start of the last incomplete `diff --git ` file block so all
  // retained file blocks have complete unified diff hunks.
  const fileMarker = "\ndiff --git ";
  const lastFileBoundary = textPrefix.lastIndexOf(fileMarker);
  if (lastFileBoundary > 0) {
    const cleanFiles = `${textPrefix.slice(0, lastFileBoundary)}\n`;
    const byteLength = Buffer.byteLength(cleanFiles, "utf8");
    if (byteLength <= maxBytes) {
      return { diff: cleanFiles, byteLength, truncated: true, incompleteHunk: false };
    }
  }
  // Next prefer the start of the last incomplete `@@ ` hunk header if the header before it exists.
  const hunkMarker = "\n@@ ";
  const firstHunkBoundary = textPrefix.indexOf(hunkMarker);
  const lastHunkBoundary = textPrefix.lastIndexOf(hunkMarker);
  if (firstHunkBoundary >= 0 && lastHunkBoundary > firstHunkBoundary) {
    const cleanHunks = `${textPrefix.slice(0, lastHunkBoundary)}\n`;
    const byteLength = Buffer.byteLength(cleanHunks, "utf8");
    if (byteLength <= maxBytes) {
      return { diff: cleanHunks, byteLength, truncated: true, incompleteHunk: false };
    }
  }
  // Fallback for a single oversized hunk: cut at the last complete newline within maxBytes.
  const lastNewline = textPrefix.lastIndexOf("\n");
  const sliced = lastNewline > 0 ? textPrefix.slice(0, lastNewline + 1) : textPrefix;
  return { diff: sliced, byteLength: Buffer.byteLength(sliced, "utf8"), truncated: true, incompleteHunk: true };
}
interface ExecGitResult {
  stdout: Buffer;
  stderr: string;
  hitMaxBuffer: boolean;
}
function runGitExecFile(args: readonly string[], cwd: string, execFileImpl: ExecFileFn): Promise<ExecGitResult> {
  return new Promise((resolve, reject) => {
    execFileImpl(
      "git",
      [...args],
      { cwd, encoding: "buffer", maxBuffer: EXEC_MAX_BUFFER_BYTES, windowsHide: true },
      (error, stdout, stderr) => {
        const outBuf = Buffer.isBuffer(stdout)
          ? stdout
          : Buffer.from(typeof stdout === "string" ? stdout : "", "utf8");
        const errText = Buffer.isBuffer(stderr)
          ? stderr.toString("utf8")
          : typeof stderr === "string"
            ? stderr
            : "";
        if (error) {
          const errCode = (error as NodeJS.ErrnoException).code;
          if (errCode === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && outBuf.byteLength >= MAX_DIFF_BYTES) {
            resolve({ stdout: outBuf, stderr: errText, hitMaxBuffer: true });
            return;
          }
          const detail = errText.trim() || error.message;
          const wrapped = new GitDiffError("GIT_FAILED", detail);
          (wrapped as GitDiffError & { stderr?: string; exitCode?: unknown }).stderr = errText;
          (wrapped as GitDiffError & { stderr?: string; exitCode?: unknown }).exitCode = errCode;
          reject(wrapped);
          return;
        }
        resolve({ stdout: outBuf, stderr: errText, hitMaxBuffer: false });
      },
    );
  });
}
function isUnbornHeadError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    msg.includes("ambiguous argument 'head'") ||
    msg.includes("unknown revision or path not in the working tree") ||
    msg.includes("bad revision 'head'")
  );
}
function isUnknownRevisionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  if (msg.includes("no merge base")) return false;
  return msg.includes("unknown revision") || msg.includes("ambiguous argument") || msg.includes("bad revision");
}
async function resolveRepoMetadata(
  cwd: string,
  execFileImpl: ExecFileFn,
): Promise<{ headSha: string | null; repoName: string }> {
  let headSha: string | null = null;
  try {
    const headRes = await runGitExecFile(["rev-parse", "--verify", "HEAD"], cwd, execFileImpl);
    const parsedSha = headRes.stdout.toString("utf8").trim();
    if (/^[0-9a-fA-F]{7,64}$/.test(parsedSha)) {
      headSha = parsedSha;
    }
  } catch {
    headSha = null;
  }
  let remoteUrl = "";
  try {
    const remoteRes = await runGitExecFile(["config", "--get", "remote.origin.url"], cwd, execFileImpl);
    remoteUrl = remoteRes.stdout.toString("utf8").trim();
  } catch {
    remoteUrl = "";
  }
  return { headSha, repoName: parseRepoSlugFromRemote(remoteUrl, path.basename(cwd)) };
}
const DIFF_BASE_ARGS = [
  "diff",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--ignore-submodules=none",
  "--submodule=short",
  "--src-prefix=a/",
  "--dst-prefix=b/",
] as const;
function assertPlainUnifiedDiff(buf: Buffer): void {
  if (buf.byteLength === 0) return;
  const text = buf.toString("utf8");
  if (!text.startsWith("diff --git ")) {
    throw new GitDiffError("GIT_FAILED", "Git returned non-standard diff output instead of a plain unified diff.");
  }
  const lines = text.split("\n");
  for (const line of lines) {
    if (line.length === 0) continue;
    const prefix = line[0];
    // Content and hunk lines start with '+', '-', ' ', or '\' ("No newline at end of file")
    // except file header markers '--- ' and '+++ '. Check structural/control lines for ANSI escapes.
    const isContentLine =
      (prefix === "+" && !line.startsWith("+++ ")) ||
      (prefix === "-" && !line.startsWith("--- ")) ||
      prefix === " " ||
      prefix === "\\";
    if (!isContentLine && line.includes("\x1b")) {
      throw new GitDiffError(
        "GIT_FAILED",
        "Git diff control lines contained ANSI terminal escape sequences; refusing colored diff output.",
      );
    }
  }
}
function concatDiffBuffers(first: Buffer, second: Buffer): Buffer {
  if (first.byteLength === 0) return second;
  if (second.byteLength === 0) return first;
  const needsNewline = first[first.byteLength - 1] !== 0x0a;
  return needsNewline ? Buffer.concat([first, Buffer.from("\n", "utf8"), second]) : Buffer.concat([first, second]);
}
function buildUntrackedFileDiffBlock(gitPath: string, fileBuf: Buffer): Buffer {
  if (fileBuf.byteLength === 0) {
    return Buffer.from(`diff --git a/${gitPath} b/${gitPath}\nnew file mode 100644\n`, "utf8");
  }
  if (fileBuf.subarray(0, 8192).includes(0)) {
    return Buffer.from(
      `diff --git a/${gitPath} b/${gitPath}\nnew file mode 100644\nBinary files /dev/null and b/${gitPath} differ\n`,
      "utf8",
    );
  }
  const normalizedText = fileBuf.toString("utf8").replace(/\r\n/g, "\n");
  const hasTrailingNewline = normalizedText.endsWith("\n");
  const rawLines = hasTrailingNewline ? normalizedText.slice(0, -1).split("\n") : normalizedText.split("\n");
  const hunkHeader = rawLines.length === 1 ? "@@ -0,0 +1 @@" : `@@ -0,0 +1,${rawLines.length} @@`;
  const bodyLines = rawLines.map((line) => `+${line}`).join("\n");
  const eofMarker = hasTrailingNewline ? "" : "\n\\ No newline at end of file";
  return Buffer.from(
    `diff --git a/${gitPath} b/${gitPath}\n` +
      `new file mode 100644\n` +
      `--- /dev/null\n` +
      `+++ b/${gitPath}\n` +
      `${hunkHeader}\n` +
      `${bodyLines}${eofMarker}\n`,
    "utf8",
  );
}
async function appendUntrackedFiles(params: {
  cwd: string;
  trackedBuffer: Buffer;
  maxBytes: number;
  execFileImpl: ExecFileFn;
}): Promise<{ combined: Buffer; truncated: boolean; reasons: string[] }> {
  const { cwd, trackedBuffer, maxBytes, execFileImpl } = params;
  const lsRes = await runGitExecFile(["ls-files", "--others", "--exclude-standard", "-z"], cwd, execFileImpl);
  if (lsRes.stdout.byteLength === 0 && !lsRes.hitMaxBuffer) {
    return { combined: trackedBuffer, truncated: false, reasons: [] };
  }
  const normalizedRoot = path.resolve(cwd);
  const rawEntryBuffers: Buffer[] = [];
  let startIdx = 0;
  for (let i = 0; i < lsRes.stdout.byteLength; i++) {
    if (lsRes.stdout[i] === 0) {
      if (i > startIdx) {
        rawEntryBuffers.push(lsRes.stdout.subarray(startIdx, i));
      }
      startIdx = i + 1;
    }
  }
  if (!lsRes.hitMaxBuffer && startIdx < lsRes.stdout.byteLength) {
    rawEntryBuffers.push(lsRes.stdout.subarray(startIdx));
  }
  let accumulatedBytes = trackedBuffer.byteLength;
  let truncated = lsRes.hitMaxBuffer;
  const reasons: string[] = [];
  if (lsRes.hitMaxBuffer) {
    reasons.push("Untracked file listing exceeded local capture buffer; some untracked paths were omitted.");
  }
  const parts: Buffer[] = trackedBuffer.byteLength > 0 ? [trackedBuffer] : [];
  const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
  for (const rawBuf of rawEntryBuffers) {
    let relRaw: string;
    try {
      relRaw = utf8Decoder.decode(rawBuf);
    } catch {
      truncated = true;
      reasons.push("Skipped untracked file with non-UTF-8 path.");
      continue;
    }
    // Preserve literal backslashes on POSIX; convert directory separators only on Windows.
    const gitPath = process.platform === "win32" ? relRaw.replace(/\\/g, "/") : relRaw;
    if (
      gitPath.length === 0 ||
      gitPath.startsWith("/") ||
      gitPath.startsWith("../") ||
      gitPath.includes("/../") ||
      gitPath.includes("\n") ||
      gitPath.includes("\r") ||
      gitPath.includes("\t") ||
      gitPath.includes('"') ||
      (process.platform !== "win32" && gitPath.includes("\\"))
    ) {
      truncated = true;
      reasons.push("Skipped untracked path requiring quoted diff headers or unsafe characters.");
      continue;
    }
    const absPath = path.resolve(normalizedRoot, relRaw);
    if (absPath === normalizedRoot || !absPath.startsWith(`${normalizedRoot}${path.sep}`)) {
      truncated = true;
      reasons.push(`Skipped untracked path '${gitPath}' outside workspace root.`);
      continue;
    }
    if (accumulatedBytes > maxBytes) {
      truncated = true;
      reasons.push(
        `Omitted remaining untracked files starting at '${gitPath}' after reaching the ${maxBytes.toLocaleString("en-US")}-byte local capture cap.`,
      );
      break;
    }
    // Reject symlink parent directories inside workspace before opening with O_NOFOLLOW.
    const relFromRoot = path.relative(normalizedRoot, absPath);
    const parentSegments = relFromRoot.split(path.sep).slice(0, -1);
    let cursorDir = normalizedRoot;
    let symlinkParent = false;
    for (const seg of parentSegments) {
      cursorDir = path.join(cursorDir, seg);
      try {
        const pst = fs.lstatSync(cursorDir);
        if (pst.isSymbolicLink() || !pst.isDirectory()) {
          symlinkParent = true;
          break;
        }
      } catch {
        symlinkParent = true;
        break;
      }
    }
    if (symlinkParent) {
      truncated = true;
      reasons.push(`Skipped untracked symbolic link path '${gitPath}'.`);
      continue;
    }
    let fd: number;
    try {
      const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
      fd = fs.openSync(absPath, openFlags);
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? (err as { code?: unknown }).code : undefined;
      if (code === "ENOENT") continue;
      truncated = true;
      if (code === "ELOOP" || code === "EMLINK") {
        reasons.push(`Skipped untracked symbolic link '${gitPath}'.`);
      } else {
        let isSym = false;
        try {
          isSym = fs.lstatSync(absPath).isSymbolicLink();
        } catch {
          isSym = false;
        }
        reasons.push(
          isSym
            ? `Skipped untracked symbolic link '${gitPath}'.`
            : `Skipped unreadable or non-regular untracked file '${gitPath}'.`,
        );
      }
      continue;
    }
    let fileBuf: Buffer | null = null;
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) {
        truncated = true;
        reasons.push(`Skipped untracked non-regular file '${gitPath}'.`);
        continue;
      }
      if (st.size > maxBytes) {
        truncated = true;
        reasons.push(
          `Skipped oversized untracked file '${gitPath}' (${st.size.toLocaleString("en-US")} bytes exceeds ${maxBytes.toLocaleString("en-US")}-byte limit).`,
        );
        continue;
      }
      const readLimit = maxBytes + 1;
      const chunks: Buffer[] = [];
      let totalRead = 0;
      const scratch = Buffer.allocUnsafe(Math.min(65536, readLimit));
      while (totalRead < readLimit) {
        const want = Math.min(scratch.byteLength, readLimit - totalRead);
        const n = fs.readSync(fd, scratch, 0, want, totalRead);
        if (n <= 0) break;
        chunks.push(Buffer.from(scratch.subarray(0, n)));
        totalRead += n;
      }
      if (totalRead > maxBytes) {
        truncated = true;
        reasons.push(
          `Skipped oversized untracked file '${gitPath}' (exceeds ${maxBytes.toLocaleString("en-US")}-byte limit).`,
        );
        continue;
      }
      fileBuf = chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, totalRead);
    } catch {
      truncated = true;
      reasons.push(`Skipped unreadable untracked file '${gitPath}'.`);
      continue;
    } finally {
      try {
        fs.closeSync(fd);
      } catch (closeErr) {
        if ((closeErr as NodeJS.ErrnoException)?.code === "EIO") truncated = true;
      }
    }
    const block = buildUntrackedFileDiffBlock(gitPath, fileBuf);
    if (parts.length > 0) {
      const prev = parts[parts.length - 1]!;
      if (prev.byteLength > 0 && prev[prev.byteLength - 1] !== 0x0a) {
        parts.push(Buffer.from("\n", "utf8"));
        accumulatedBytes += 1;
      }
    }
    parts.push(block);
    accumulatedBytes += block.byteLength;
  }
  const combined = parts.length === 0 ? Buffer.alloc(0) : Buffer.concat(parts);
  return { combined, truncated, reasons };
}
export async function captureWorkingTreeDiff(
  cwd: string,
  options?: { maxBytes?: number; execFileImpl?: ExecFileFn },
): Promise<GitDiffCapture> {
  const maxBytes = options?.maxBytes ?? MAX_DIFF_BYTES;
  const execFileImpl = options?.execFileImpl ?? execFile;
  const meta = await resolveRepoMetadata(cwd, execFileImpl);
  const usedUnbornFallback = meta.headSha === null;
  const stagedArgs = meta.headSha
    ? [...DIFF_BASE_ARGS, "--cached", meta.headSha, "--"]
    : [...DIFF_BASE_ARGS, "--cached", "--"];
  const unstagedArgs = [...DIFF_BASE_ARGS, "--"];
  let stagedRes: ExecGitResult;
  let unstagedRes: ExecGitResult;
  try {
    [stagedRes, unstagedRes] = await Promise.all([
      runGitExecFile(stagedArgs, cwd, execFileImpl),
      runGitExecFile(unstagedArgs, cwd, execFileImpl),
    ]);
  } catch (err) {
    if (!meta.headSha || !isUnbornHeadError(err)) {
      throw err;
    }
    [stagedRes, unstagedRes] = await Promise.all([
      runGitExecFile([...DIFF_BASE_ARGS, "--cached", "--"], cwd, execFileImpl),
      runGitExecFile(unstagedArgs, cwd, execFileImpl),
    ]);
  }
  assertPlainUnifiedDiff(stagedRes.stdout);
  assertPlainUnifiedDiff(unstagedRes.stdout);
  const hitMaxBuffer = stagedRes.hitMaxBuffer || unstagedRes.hitMaxBuffer;
  const rawBuffer = concatDiffBuffers(stagedRes.stdout, unstagedRes.stdout);
  const withUntracked = await appendUntrackedFiles({ cwd, trackedBuffer: rawBuffer, maxBytes, execFileImpl });
  const capped = capDiffBuffer(withUntracked.combined, maxBytes);
  const partialReasons: string[] = [];
  if (capped.truncated || hitMaxBuffer) {
    partialReasons.push(
      `Local diff exceeded the ${maxBytes.toLocaleString("en-US")}-byte capture limit and was truncated before transmission.`,
    );
  }
  for (const r of withUntracked.reasons) {
    if (!partialReasons.includes(r)) {
      partialReasons.push(r);
    }
  }
  return {
    diff: capped.diff,
    byteLength: capped.byteLength,
    truncated: capped.truncated || hitMaxBuffer || withUntracked.truncated,
    incompleteHunk: capped.incompleteHunk,
    partialReasons,
    headSha: meta.headSha,
    repoName: meta.repoName,
    usedUnbornFallback,
  };
}
export async function captureBranchDiff(
  cwd: string,
  baseRef: string,
  options?: { maxBytes?: number; execFileImpl?: ExecFileFn },
): Promise<GitDiffCapture> {
  const validatedBase = validateBaseRef(baseRef);
  const maxBytes = options?.maxBytes ?? MAX_DIFF_BYTES;
  const execFileImpl = options?.execFileImpl ?? execFile;
  const meta = await resolveRepoMetadata(cwd, execFileImpl);
  if (!meta.headSha) {
    throw new GitDiffError(
      "GIT_FAILED",
      `Unable to compare branch against '${validatedBase}': repository HEAD has no commits yet.`,
    );
  }
  const candidates =
    validatedBase === "origin/HEAD" ? ["origin/HEAD", "origin/main", "origin/master"] : [validatedBase];
  let res: ExecGitResult | null = null;
  let lastErr: unknown = null;
  for (const ref of candidates) {
    try {
      res = await runGitExecFile([...DIFF_BASE_ARGS, `${ref}...${meta.headSha}`, "--"], cwd, execFileImpl);
      break;
    } catch (err) {
      lastErr = err;
      if (candidates.length === 1 || !isUnknownRevisionError(err)) {
        break;
      }
    }
  }
  if (!res) {
    const reason = lastErr instanceof Error ? lastErr.message : String(lastErr);
    throw new GitDiffError("GIT_FAILED", `Unable to compare branch against '${validatedBase}': ${reason}`);
  }
  assertPlainUnifiedDiff(res.stdout);
  const capped = capDiffBuffer(res.stdout, maxBytes);
  const truncated = capped.truncated || res.hitMaxBuffer;
  const partialReasons = truncated
    ? [
        `Local branch diff exceeded the ${maxBytes.toLocaleString("en-US")}-byte capture limit and was truncated before transmission.`,
      ]
    : [];
  return {
    diff: capped.diff,
    byteLength: capped.byteLength,
    truncated,
    incompleteHunk: capped.incompleteHunk,
    partialReasons,
    headSha: meta.headSha,
    repoName: meta.repoName,
    usedUnbornFallback: false,
  };
}
