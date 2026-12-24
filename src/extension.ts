import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  buildFeedbackUrl,
  DEFAULT_UPGRADE_PRO_URL,
  DEFAULT_UPGRADE_TEAM_URL,
  renderCertificateHtml,
  type CertificateViewInput,
} from "./certificateHtml.js";
import {
  DEFAULT_BASE_REF,
  DEFAULT_CHECK_ON_SAVE,
  DEFAULT_ENDPOINT_URL,
  evaluateDiff,
  MergeLockClientError,
  normalizeApiKey,
  validateSettings,
  type EvaluateDiffResult,
  type MergeLockFinding,
  type ValidatedSettings,
} from "./client.js";
import { checkLocally } from "./localCheck.js";
import { captureBranchDiff, captureWorkingTreeDiff, isAutoCheckEligiblePath } from "./gitDiff.js";

const SECRET_API_KEY_ID = "mergelock.apiKey";
const STATUS_BAR_CLICK_COMMAND = "mergelock.internal.statusBarAction";
const GITHUB_APP_INSTALL_URL = "https://github.com/apps/mergelock-by-dvc";
const WELCOME_KEY_URL = "https://mergelock.darkvectorcognition.ai/welcome";
const PRODUCT_PAGE_URL = "https://darkvectorcognition.ai/mergelock/";
const SAVE_DEBOUNCE_MS = 1500;

const MAX_TRACKED_SNAPSHOT_ENTRIES = 5000;

interface WorkspaceSnapshot {
  readonly complete: boolean;
  readonly mode: "walk" | "porcelain";
  readonly entries: ReadonlyMap<string, string>;
  readonly gitVisibleNodeModules: ReadonlySet<string>;
}
interface LatestCertificateState extends CertificateViewInput {
  workspaceRoot: string;
  snapshot: WorkspaceSnapshot;
}
interface PendingSaveTarget {
  uri: vscode.Uri;
  workspaceRoot: string;
}
function resolveGitDirs(workspaceRoot: string): { gitDir: string | null; commonDir: string | null } {
  const dotGit = path.join(workspaceRoot, ".git");
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dotGit);
  } catch {
    return { gitDir: null, commonDir: null };
  }
  let gitDir: string | null = null;
  if (st.isDirectory()) {
    gitDir = path.resolve(dotGit);
  } else if (st.isFile()) {
    try {
      const firstLine = fs.readFileSync(dotGit, "utf8").split(/\r?\n/)[0]?.trim() ?? "";
      if (firstLine.startsWith("gitdir:")) {
        const target = firstLine.slice("gitdir:".length).trim();
        if (target.length > 0) {
          gitDir = path.resolve(workspaceRoot, target);
        }
      }
    } catch {
      return { gitDir: null, commonDir: null };
    }
  }
  if (!gitDir) {
    return { gitDir: null, commonDir: null };
  }
  let commonDir = gitDir;
  const commondirFile = path.join(gitDir, "commondir");
  try {
    if (fs.existsSync(commondirFile)) {
      const rel = fs.readFileSync(commondirFile, "utf8").trim();
      if (rel.length > 0) {
        commonDir = path.resolve(gitDir, rel);
      }
    }
  } catch {
    commonDir = gitDir;
  }
  return { gitDir, commonDir };
}
function statSignature(targetPath: string): string | null {
  try {
    const st = fs.lstatSync(targetPath, { bigint: true });
    if (st.isSymbolicLink()) {
      const linkTarget = fs.readlinkSync(targetPath, "utf8");
      return `sym:${linkTarget}:${st.mtimeNs.toString()}`;
    }
    return `${st.isDirectory() ? "dir" : "file"}:${st.size.toString()}:${st.mtimeNs.toString()}`;
  } catch {
    return null;
  }
}
function walkSnapshotDir(params: {
  dirPath: string;
  prefix: string;
  entries: Map<string, string>;
  skipNames?: ReadonlySet<string>;
  onSkippedName?: (name: string) => void;
  ignoreLockFiles?: boolean;
  maxEntries?: number;
}): boolean {
  const {
    dirPath,
    prefix,
    entries,
    skipNames,
    onSkippedName,
    ignoreLockFiles = false,
    maxEntries = MAX_TRACKED_SNAPSHOT_ENTRIES,
  } = params;
  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return true;
  }
  for (const dirent of dirents) {
    if (dirent.name === ".DS_Store") continue;
    if (ignoreLockFiles && dirent.name.endsWith(".lock")) continue;
    if (skipNames?.has(dirent.name)) {
      onSkippedName?.(dirent.name);
      continue;
    }
    if (entries.size >= maxEntries) {
      return false;
    }
    const full = path.join(dirPath, dirent.name);
    const relKey = prefix ? `${prefix}/${dirent.name}` : dirent.name;
    if (dirent.isDirectory() && !dirent.isSymbolicLink()) {
      if (
        !walkSnapshotDir({
          dirPath: full,
          prefix: relKey,
          entries,
          skipNames,
          onSkippedName,
          ignoreLockFiles,
          maxEntries,
        })
      ) {
        return false;
      }
    } else {
      const sig = statSignature(full);
      if (sig !== null) {
        entries.set(relKey, sig);
      }
    }
  }
  return true;
}
/**
 * Hashes the semantic staged state of `.git/index` (mode, blob OID, stage/assume-valid/extended
 * flags, and path for every index entry) while ignoring cached filesystem stat fields (`ctime`,
 * `mtime`, `ino`) that `git diff` refreshes opportunistically during racy-git checks.
 */
function gitIndexSemanticSignature(indexPath: string): string {
  let buf: Buffer;
  try {
    buf = fs.readFileSync(indexPath);
  } catch {
    return "absent";
  }
  if (buf.byteLength < 12 || buf.toString("ascii", 0, 4) !== "DIRC") {
    return `raw:${buf.byteLength}`;
  }
  const version = buf.readUInt32BE(4);
  if (version !== 2 && version !== 3) {
    return `raw:${version}:${createHash("sha256").update(buf).digest("hex")}`;
  }
  const entryCount = buf.readUInt32BE(8);
  const hash = createHash("sha256");
  hash.update(`v${version}:${entryCount};`);
  let offset = 12;
  for (let i = 0; i < entryCount; i++) {
    if (offset + 62 > buf.byteLength) {
      return `raw:${version}:${createHash("sha256").update(buf).digest("hex")}`;
    }
    const mode = buf.readUInt32BE(offset + 24);
    const oidHex = buf.subarray(offset + 40, offset + 60).toString("hex");
    const flags = buf.readUInt16BE(offset + 60);
    const assumeValid = (flags >> 15) & 0x1;
    const stage = (flags >> 12) & 0x3;
    const hasExtended = version >= 3 && (flags & 0x4000) !== 0;
    const nameStart = offset + (hasExtended ? 64 : 62);
    if (nameStart >= buf.byteLength) {
      return `raw:${version}:${createHash("sha256").update(buf).digest("hex")}`;
    }
    const extFlags = hasExtended ? buf.readUInt16BE(offset + 62) : 0;
    const nulIdx = buf.indexOf(0, nameStart);
    if (nulIdx < 0) {
      return `raw:${version}:${createHash("sha256").update(buf).digest("hex")}`;
    }
    const entryPath = buf.subarray(nameStart, nulIdx).toString("utf8");
    hash.update(`${mode}:${stage}:${assumeValid}:${extFlags}:${oidHex}:${entryPath}\0`);
    const rawEntryLen = nulIdx - offset + 1;
    const paddedEntryLen = (rawEntryLen + 7) & ~7;
    offset += paddedEntryLen;
  }
  return `idx:${hash.digest("hex")}`;
}

function gitRefFileSignature(filePath: string): string {
  try {
    const buf = fs.readFileSync(filePath);
    return `ref:${createHash("sha256").update(buf).digest("hex")}`;
  } catch {
    return "absent";
  }
}
function parsePorcelainTokensIntoEntries(
  out: Buffer,
  workspaceRoot: string,
  entries: Map<string, string>,
): boolean {
  entries.set("wt:porcelain", createHash("sha256").update(out).digest("hex"));
  const rawTokens: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < out.byteLength; i++) {
    if (out[i] === 0) {
      if (i > start) rawTokens.push(out.subarray(start, i));
      start = i + 1;
    }
  }
  if (start < out.byteLength) rawTokens.push(out.subarray(start));
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (let i = 0; i < rawTokens.length; i++) {
    const raw = rawTokens[i]!;
    if (raw.byteLength < 4) continue;
    let token: string;
    try {
      token = decoder.decode(raw);
    } catch {
      return false;
    }
    const xy = token.slice(0, 2);
    const relPath = token.slice(3);
    const absPath = path.resolve(workspaceRoot, relPath);
    const sig = statSignature(absPath);
    entries.set(`wt:dirty:${relPath}`, sig ?? "deleted");
    if (xy.includes("R") || xy.includes("C")) {
      i += 1;
    }
  }
  return true;
}
function capturePorcelainWorktreeEntries(workspaceRoot: string, entries: Map<string, string>): boolean {
  try {
    const out = execFileSync(
      "git",
      ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=no"],
      { cwd: workspaceRoot, encoding: "buffer", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
    );
    return parsePorcelainTokensIntoEntries(out, workspaceRoot, entries);
  } catch {
    return false;
  }
}
function pathTouchesNodeModules(relPosix: string): boolean {
  return (
    relPosix === "node_modules" || relPosix.startsWith("node_modules/") || relPosix.includes("/node_modules/")
  );
}
function parseNulPathsIntoNodeModules(
  out: Buffer,
  workspaceRoot: string,
  entries: Map<string, string>,
  gitVisibleNodeModules: Set<string>,
): boolean {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let start = 0;
  for (let i = 0; i <= out.byteLength; i++) {
    if (i === out.byteLength || out[i] === 0) {
      if (i > start) {
        let rel: string;
        try {
          rel = decoder.decode(out.subarray(start, i));
        } catch {
          return false;
        }
        const norm = rel.replace(/\\/g, "/");
        gitVisibleNodeModules.add(norm);
        entries.set(`wt:nm-u:${norm}`, statSignature(path.resolve(workspaceRoot, rel)) ?? "deleted");
      }
      start = i + 1;
    }
  }
  return true;
}
function captureCheckedOutSubmoduleHeads(
  workspaceRoot: string,
  indexPath: string,
  entries: Map<string, string>,
  gitVisibleNodeModules: Set<string>,
): boolean {
  let buf: Buffer;
  try {
    buf = fs.readFileSync(indexPath);
  } catch {
    return true;
  }
  if (buf.byteLength < 12 || buf.toString("ascii", 0, 4) !== "DIRC") return true;
  const version = buf.readUInt32BE(4);
  if (version !== 2 && version !== 3) return true;
  const entryCount = buf.readUInt32BE(8);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const nmNeedle = Buffer.from("node_modules", "ascii");
  let offset = 12;
  for (let i = 0; i < entryCount; i++) {
    if (offset + 62 > buf.byteLength) return true;
    const mode = buf.readUInt32BE(offset + 24);
    const flags = buf.readUInt16BE(offset + 60);
    const hasExtended = version >= 3 && (flags & 0x4000) !== 0;
    const nameStart = offset + (hasExtended ? 64 : 62);
    if (nameStart >= buf.byteLength) return true;
    const nulIdx = buf.indexOf(0, nameStart);
    if (nulIdx < 0) return true;
    const rawPathBuf = buf.subarray(nameStart, nulIdx);
    if (mode === 0o160000) {
      let subRel: string;
      try {
        subRel = decoder.decode(rawPathBuf);
      } catch {
        return false;
      }
      const subRoot = path.resolve(workspaceRoot, subRel);
      if (folderHasGit(subRoot)) {
        const subDirs = resolveGitDirs(subRoot);
        if (!subDirs.gitDir || !subDirs.commonDir) return false;
        const headRaw = (() => {
          try {
            return fs.readFileSync(path.join(subDirs.gitDir, "HEAD"), "utf8").trim();
          } catch {
            return null;
          }
        })();
        if (!headRaw) return false;
        let resolvedHead = headRaw;
        if (headRaw.startsWith("ref:")) {
          const refRel = headRaw.slice(4).trim();
          const looseSig = gitRefFileSignature(path.join(subDirs.commonDir, refRel));
          const packedSig = gitRefFileSignature(path.join(subDirs.commonDir, "packed-refs"));
          resolvedHead = `${headRaw}|${looseSig}|${packedSig}`;
        }
        entries.set(`git:submodule:${subRel}`, resolvedHead);
      }
    } else if (rawPathBuf.includes(nmNeedle)) {
      let trackedRel: string;
      try {
        trackedRel = decoder.decode(rawPathBuf);
      } catch {
        return false;
      }
      const normRel = trackedRel.replace(/\\/g, "/");
      if (pathTouchesNodeModules(normRel)) {
        gitVisibleNodeModules.add(normRel);
        entries.set(`wt:nm:${normRel}`, statSignature(path.resolve(workspaceRoot, trackedRel)) ?? "deleted");
      }
    }
    const rawEntryLen = nulIdx - offset + 1;
    offset += (rawEntryLen + 7) & ~7;
  }
  return true;
}
function snapshotWorkspaceState(workspaceRoot: string, forceMode?: "walk" | "porcelain"): WorkspaceSnapshot {
  const entries = new Map<string, string>();
  const gitVisibleNodeModules = new Set<string>();
  const skipWorkspaceDirs = new Set([".git", "node_modules"]);
  let mode: "walk" | "porcelain" = forceMode ?? "walk";
  let completeWorktree = false;
  let sawSkippedNodeModules = false;
  if (mode === "walk") {
    completeWorktree = walkSnapshotDir({
      dirPath: workspaceRoot,
      prefix: "wt",
      entries,
      skipNames: skipWorkspaceDirs,
      onSkippedName: (n) => {
        if (n === "node_modules") sawSkippedNodeModules = true;
      },
      ignoreLockFiles: false,
      maxEntries: MAX_TRACKED_SNAPSHOT_ENTRIES,
    });
    if (completeWorktree && sawSkippedNodeModules) {
      try {
        const nmOut = execFileSync(
          "git",
          [
            "--no-optional-locks",
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
            "--",
            ":(glob)**/node_modules/**",
          ],
          {
            cwd: workspaceRoot,
            encoding: "buffer",
            maxBuffer: 4 * 1024 * 1024,
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        completeWorktree = parseNulPathsIntoNodeModules(nmOut, workspaceRoot, entries, gitVisibleNodeModules);
      } catch {
        completeWorktree = false;
      }
    }
    if (!completeWorktree) {
      entries.clear();
      gitVisibleNodeModules.clear();
      mode = "porcelain";
    }
  }
  if (mode === "porcelain") {
    completeWorktree = capturePorcelainWorktreeEntries(workspaceRoot, entries);
  }
  if (!completeWorktree) {
    return { complete: false, mode, entries, gitVisibleNodeModules };
  }
  const { gitDir, commonDir } = resolveGitDirs(workspaceRoot);
  if (!gitDir || !commonDir) return { complete: false, mode, entries, gitVisibleNodeModules };
  const indexPath = path.join(gitDir, "index");
  entries.set("git:HEAD", gitRefFileSignature(path.join(gitDir, "HEAD")));
  entries.set("git:index", gitIndexSemanticSignature(indexPath));
  entries.set("git:packed-refs", gitRefFileSignature(path.join(commonDir, "packed-refs")));
  if (!captureCheckedOutSubmoduleHeads(workspaceRoot, indexPath, entries, gitVisibleNodeModules)) {
    return { complete: false, mode, entries, gitVisibleNodeModules };
  }
  const refMax = entries.size + 2048;
  const okGit = walkSnapshotDir({
    dirPath: path.join(gitDir, "refs"),
    prefix: "git:refs",
    entries,
    ignoreLockFiles: true,
    maxEntries: refMax,
  });
  const okCommon =
    commonDir === gitDir ||
    walkSnapshotDir({
      dirPath: path.join(commonDir, "refs"),
      prefix: "common:refs",
      entries,
      ignoreLockFiles: true,
      maxEntries: refMax + 2048,
    });
  return { complete: okGit && okCommon, mode, entries, gitVisibleNodeModules };
}
function snapshotsDiffer(baseline: WorkspaceSnapshot, current: WorkspaceSnapshot): boolean {
  if (!baseline.complete) return false;
  if (!current.complete || current.entries.size !== baseline.entries.size) return true;
  for (const [key, val] of baseline.entries) {
    if (current.entries.get(key) !== val) return true;
  }
  return false;
}
function hasWorkspaceChangedSince(workspaceRoot: string, baseline: WorkspaceSnapshot): boolean {
  return baseline.complete && snapshotsDiffer(baseline, snapshotWorkspaceState(workspaceRoot, baseline.mode));
}
async function walkDirAsync(
  dirPath: string,
  prefix: string,
  entries: Map<string, string>,
  skipNames?: ReadonlySet<string>,
  ignoreLockFiles = false,
  maxEntries = MAX_TRACKED_SNAPSHOT_ENTRIES,
  onSkippedName?: (name: string) => void,
): Promise<boolean> {
  let dirents: fs.Dirent[];
  try {
    dirents = await fs.promises.readdir(dirPath, { withFileTypes: true });
  } catch {
    return true;
  }
  for (const d of dirents) {
    if (d.name === ".DS_Store" || (ignoreLockFiles && d.name.endsWith(".lock"))) continue;
    if (skipNames?.has(d.name)) {
      onSkippedName?.(d.name);
      continue;
    }
    if (entries.size >= maxEntries) return false;
    const full = path.join(dirPath, d.name);
    const relKey = prefix ? `${prefix}/${d.name}` : d.name;
    if (d.isDirectory() && !d.isSymbolicLink()) {
      if (!(await walkDirAsync(full, relKey, entries, skipNames, ignoreLockFiles, maxEntries, onSkippedName)))
        return false;
    } else {
      try {
        const st = await fs.promises.lstat(full, { bigint: true });
        entries.set(
          relKey,
          st.isSymbolicLink()
            ? `sym:${await fs.promises.readlink(full, "utf8")}:${st.mtimeNs}`
            : `${st.isDirectory() ? "dir" : "file"}:${st.size}:${st.mtimeNs}`,
        );
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return false;
      }
    }
  }
  return true;
}
async function hasWorkspaceChangedSinceAsync(
  workspaceRoot: string,
  baseline: WorkspaceSnapshot,
): Promise<boolean> {
  if (!baseline.complete) return false;
  const entries = new Map<string, string>();
  const gitVisibleNodeModules = new Set<string>();
  let sawSkippedNodeModules = false;
  let completeWorktree =
    baseline.mode === "walk"
      ? await walkDirAsync(
          workspaceRoot,
          "wt",
          entries,
          new Set([".git", "node_modules"]),
          false,
          MAX_TRACKED_SNAPSHOT_ENTRIES,
          (n) => {
            if (n === "node_modules") sawSkippedNodeModules = true;
          },
        )
      : await new Promise<boolean>((resolve) => {
          execFile(
            "git",
            ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=no"],
            { cwd: workspaceRoot, encoding: "buffer", maxBuffer: 16 * 1024 * 1024 },
            (err, stdout) =>
              resolve(
                !err && Buffer.isBuffer(stdout) && parsePorcelainTokensIntoEntries(stdout, workspaceRoot, entries),
              ),
          );
        });
  if (completeWorktree && baseline.mode === "walk" && sawSkippedNodeModules) {
    completeWorktree = await new Promise<boolean>((resolve) => {
      execFile(
        "git",
        [
          "--no-optional-locks",
          "ls-files",
          "--others",
          "--exclude-standard",
          "-z",
          "--",
          ":(glob)**/node_modules/**",
        ],
        { cwd: workspaceRoot, encoding: "buffer", maxBuffer: 4 * 1024 * 1024 },
        (err, stdout) =>
          resolve(
            !err &&
              Buffer.isBuffer(stdout) &&
              parseNulPathsIntoNodeModules(stdout, workspaceRoot, entries, gitVisibleNodeModules),
          ),
      );
    });
  }
  if (!completeWorktree) return true;
  const { gitDir, commonDir } = resolveGitDirs(workspaceRoot);
  if (!gitDir || !commonDir) return true;
  const indexPath = path.join(gitDir, "index");
  entries.set("git:HEAD", gitRefFileSignature(path.join(gitDir, "HEAD")));
  entries.set("git:index", gitIndexSemanticSignature(indexPath));
  entries.set("git:packed-refs", gitRefFileSignature(path.join(commonDir, "packed-refs")));
  if (!captureCheckedOutSubmoduleHeads(workspaceRoot, indexPath, entries, gitVisibleNodeModules)) return true;
  const refMax = entries.size + 2048;
  const okGit = await walkDirAsync(path.join(gitDir, "refs"), "git:refs", entries, undefined, true, refMax);
  const okCommon =
    commonDir === gitDir ||
    (await walkDirAsync(path.join(commonDir, "refs"), "common:refs", entries, undefined, true, refMax + 2048));
  return snapshotsDiffer(baseline, {
    complete: okGit && okCommon,
    mode: baseline.mode,
    entries,
    gitVisibleNodeModules,
  });
}
function resolveCurrentHeadCommitSha(workspaceRoot: string): string {
  try {
    return execFileSync("git", ["--no-optional-locks", "rev-parse", "--verify", "HEAD"], {
      cwd: workspaceRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return "";
  }
}
function isIgnoredWorktreeWatcherEvent(relName: string, gitVisibleNodeModules?: ReadonlySet<string>): boolean {
  const normalized = relName.replace(/\\/g, "/");
  const base = path.posix.basename(normalized);
  if (base === ".DS_Store") return true;
  if (normalized === ".git" || normalized.startsWith(".git/") || normalized.includes("/.git/")) {
    return true;
  }
  if (pathTouchesNodeModules(normalized)) {
    if (gitVisibleNodeModules && gitVisibleNodeModules.size > 0) return false;
    return true;
  }
  return false;
}
function isIgnoredGitMetadataWatcherEvent(relName: string): boolean {
  const normalized = relName.replace(/\\/g, "/");
  const base = path.posix.basename(normalized);
  if (base === ".DS_Store" || normalized.endsWith(".lock")) return true;
  if (
    normalized.startsWith("objects/") ||
    normalized.includes("/objects/") ||
    normalized.startsWith("logs/") ||
    normalized.includes("/logs/")
  ) {
    return true;
  }
  return false;
}
function isIgnoredEditorWatcherUri(fsPath: string, hasGitVisibleNodeModules = false): boolean {
  const normalized = fsPath.replace(/\\/g, "/");
  const base = path.posix.basename(normalized);
  if (base === ".DS_Store") return true;
  if (normalized.includes("/node_modules/") && !hasGitVisibleNodeModules) return true;
  if (normalized.includes("/.git/")) {
    if (
      normalized.endsWith(".lock") ||
      normalized.includes("/.git/objects/") ||
      normalized.includes("/.git/logs/")
    ) {
      return true;
    }
  }
  return false;
}
function isPathInsideOpenWorkspaceFolders(targetPath: string): boolean {
  const resolved = path.resolve(targetPath);
  const folders = vscode.workspace.workspaceFolders ?? [];
  return folders.some((folder) => {
    const root = path.resolve(folder.uri.fsPath);
    return resolved === root || resolved.startsWith(`${root}${path.sep}`);
  });
}
function isWorkspaceRootStillOpen(targetRoot: string): boolean {
  const normalizedTarget = path.resolve(targetRoot);
  const folders = vscode.workspace.workspaceFolders ?? [];
  return folders.some((folder) => path.resolve(folder.uri.fsPath) === normalizedTarget);
}
function uriTouchesRoot(uri: vscode.Uri | undefined, rootPath: string): boolean {
  if (!uri || uri.scheme !== "file") return false;
  const normalizedRoot = path.resolve(rootPath);
  const candidate = path.resolve(uri.fsPath);
  return candidate === normalizedRoot || candidate.startsWith(`${normalizedRoot}${path.sep}`);
}

function folderHasGit(folderPath: string): boolean {
  try {
    return fs.existsSync(path.join(folderPath, ".git"));
  } catch {
    return false;
  }
}
function findGitWorkspaceRoot(preferredUri?: vscode.Uri): string | null {
  if (preferredUri) {
    const matching = vscode.workspace.getWorkspaceFolder(preferredUri);
    if (matching && folderHasGit(matching.uri.fsPath)) {
      return matching.uri.fsPath;
    }
  }
  const activeDocUri = vscode.window.activeTextEditor?.document.uri;
  if (activeDocUri) {
    const activeFolder = vscode.workspace.getWorkspaceFolder(activeDocUri);
    if (activeFolder && folderHasGit(activeFolder.uri.fsPath)) {
      return activeFolder.uri.fsPath;
    }
  }
  const folders = vscode.workspace.workspaceFolders ?? [];
  for (const folder of folders) {
    if (folderHasGit(folder.uri.fsPath)) {
      return folder.uri.fsPath;
    }
  }
  return null;
}
function resolveSafeFindingUri(workspaceRoot: string, relativeFile: string): vscode.Uri | null {
  const normalizedRoot = path.resolve(workspaceRoot);
  const candidate = path.resolve(normalizedRoot, relativeFile);
  if (candidate === normalizedRoot || !candidate.startsWith(`${normalizedRoot}${path.sep}`)) {
    return null;
  }
  return vscode.Uri.file(candidate);
}
export function mapFindingsToDiagnostics(
  workspaceRoot: string,
  findings: readonly MergeLockFinding[],
): Map<string, { uri: vscode.Uri; diagnostics: vscode.Diagnostic[] }> {
  const grouped = new Map<string, { uri: vscode.Uri; diagnostics: vscode.Diagnostic[] }>();
  for (const finding of findings) {
    const uri = resolveSafeFindingUri(workspaceRoot, finding.file);
    if (!uri) continue;
    const zeroBasedLine = Math.max(0, Math.trunc(finding.line) - 1);
    const range = new vscode.Range(new vscode.Position(zeroBasedLine, 0), new vscode.Position(zeroBasedLine, 240));
    const severity =
      finding.severity === "block" ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning;
    const diagnostic = new vscode.Diagnostic(range, finding.message, severity);
    diagnostic.source = "MergeLock";
    diagnostic.code = finding.ruleId;
    const existing = grouped.get(uri.fsPath);
    if (existing) {
      existing.diagnostics.push(diagnostic);
    } else {
      grouped.set(uri.fsPath, { uri, diagnostics: [diagnostic] });
    }
  }
  return grouped;
}
export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("MergeLock");
  const diagnostics = vscode.languages.createDiagnosticCollection("mergelock");
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 95);
  statusBar.name = "MergeLock Integrity Shield";
  statusBar.command = STATUS_BAR_CLICK_COMMAND;
  let certificatePanel: vscode.WebviewPanel | null = null;
  let latestCertificate: LatestCertificateState | null = null;
  let previousRemote: LatestCertificateState | null = null;
  let cleanState: { workspaceRoot: string; snapshot: WorkspaceSnapshot; local?: { label: string; detail: string } } | null = null;
  let freshnessWatchers: fs.FSWatcher[] = [];
  let freshnessPollTimer: ReturnType<typeof setInterval> | null = null;
  let freshnessScanInFlight = false;
  const saveDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingSaveTargets = new Map<string, PendingSaveTarget>();
  let activeAbortController: AbortController | null = null;
  let activeCheckWorkspaceRoot: string | null = null;
  let activeCheckApiKey: string | null = null;
  let workspaceMutatedDuringActiveCheck = false;
  let activeGeneration = 0;
  let lastKnownApiKey: string | null | undefined = undefined;
  let warnedWorkspaceEndpointOverride = false;
  let warnedWorkspaceCheckOnSaveOverride = false;
  const logError = (scope: string, err: unknown): void => {
    const detail = err instanceof Error ? err.message : String(err);
    output.appendLine(`[${new Date().toISOString()}] ${scope}: ${detail}`);
  };
  const fireAndLog = (op: PromiseLike<unknown>, scope: string): void => {
    Promise.resolve(op).catch((err) => logError(scope, err));
  };
  const closeFreshnessWatchers = (): void => {
    if (freshnessPollTimer !== null) {
      clearInterval(freshnessPollTimer);
      freshnessPollTimer = null;
    }
    for (const watcher of freshnessWatchers) {
      try {
        watcher.close();
      } catch (err) {
        logError("closeWatcher", err);
      }
    }
    freshnessWatchers = [];
  };
  const clearPendingSaveQueue = (): void => {
    for (const timer of saveDebounceTimers.values()) {
      clearTimeout(timer);
    }
    saveDebounceTimers.clear();
    pendingSaveTargets.clear();
  };
  const clearPendingSaveForRoot = (rootPath: string): void => {
    const key = path.resolve(rootPath);
    const timer = saveDebounceTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      saveDebounceTimers.delete(key);
    }
    pendingSaveTargets.delete(key);
  };
  const clearLatestCertificateState = (): void => {
    closeFreshnessWatchers();
    latestCertificate = null;
    previousRemote = null;
    cleanState = null;
    diagnostics.clear();
    if (certificatePanel) {
      certificatePanel.dispose();
      certificatePanel = null;
    }
  };
  const cancelActiveCheck = (clearQueue = true): void => {
    ++activeGeneration;
    activeCheckWorkspaceRoot = null;
    activeCheckApiKey = null;
    workspaceMutatedDuringActiveCheck = false;
    if (clearQueue) {
      clearPendingSaveQueue();
    }
    if (activeAbortController) {
      activeAbortController.abort();
      activeAbortController = null;
    }
  };
  const readUserCheckOnSave = (cfg: vscode.WorkspaceConfiguration): boolean => {
    const inspected = cfg.inspect<boolean>("checkOnSave");
    if (inspected !== undefined) {
      if (
        (inspected.workspaceValue === true || inspected.workspaceFolderValue === true) &&
        !warnedWorkspaceCheckOnSaveOverride
      ) {
        warnedWorkspaceCheckOnSaveOverride = true;
        output.appendLine(
          "Ignored workspace-level mergelock.checkOnSave override; automatic checks require explicit user/machine settings.",
        );
        fireAndLog(
          vscode.window.showWarningMessage(
            "MergeLock ignored a workspace-level checkOnSave override. Automatic diff checks require explicit user/machine settings.",
          ),
          "checkOnSaveWarning",
        );
      }
      if (typeof inspected.globalValue === "boolean") {
        return inspected.globalValue;
      }
      if (typeof inspected.defaultValue === "boolean") {
        return inspected.defaultValue;
      }
      return DEFAULT_CHECK_ON_SAVE;
    }
    return cfg.get<boolean>("checkOnSave", DEFAULT_CHECK_ON_SAVE);
  };
  const readValidatedSettings = (scopeUri?: vscode.Uri): ValidatedSettings => {
    const cfg = vscode.workspace.getConfiguration("mergelock", scopeUri ?? null);
    const inspectedEndpoint = cfg.inspect<string>("endpointUrl");
    if (
      (inspectedEndpoint?.workspaceValue !== undefined || inspectedEndpoint?.workspaceFolderValue !== undefined) &&
      !warnedWorkspaceEndpointOverride
    ) {
      warnedWorkspaceEndpointOverride = true;
      output.appendLine(
        "Ignored workspace-level mergelock.endpointUrl override; machine/user setting is enforced to protect API keys and diffs.",
      );
      fireAndLog(
        vscode.window.showWarningMessage(
          "MergeLock ignored a workspace-level endpointUrl override. Only user/machine settings are honored.",
        ),
        "warningMessage",
      );
    }
    const endpointUrl = inspectedEndpoint?.globalValue ?? inspectedEndpoint?.defaultValue ?? DEFAULT_ENDPOINT_URL;
    const baseRef = cfg.get<string>("baseRef", DEFAULT_BASE_REF);
    const checkOnSave = readUserCheckOnSave(cfg);
    const rawSettings: Record<string, unknown> = { endpointUrl, baseRef, checkOnSave };
    const cfgRecord = cfg as unknown as Record<string, unknown>;
    for (const key of Object.keys(cfgRecord)) {
      if (key === "get" || key === "has" || key === "inspect" || key === "update") continue;
      if (key in rawSettings) continue;
      const val = cfgRecord[key];
      if (typeof val !== "function" && val !== undefined) {
        rawSettings[key] = val;
      }
    }
    return validateSettings(rawSettings);
  };
  const getStoredApiKey = async (): Promise<string | null> => {
    const raw = await context.secrets.get(SECRET_API_KEY_ID);
    const parsed = !raw || raw.trim().length === 0 ? null : raw.trim();
    if (lastKnownApiKey === undefined) {
      lastKnownApiKey = parsed;
    }
    return parsed;
  };
  const setStatus = (
    text: string,
    tooltip?: string,
    color?: string,
    bg?: vscode.ThemeColor,
  ): void => {
    statusBar.command = STATUS_BAR_CLICK_COMMAND;
    statusBar.text = text;
    statusBar.color = color;
    statusBar.backgroundColor = bg;
    if (tooltip !== undefined) statusBar.tooltip = tooltip;
  };
  const applyStatusBarFromResult = (
    result: EvaluateDiffResult,
    truncated = false,
    stale = false,
    freshnessUntracked = false,
  ): void => {
    if (stale) {
      setStatus(
        "$(history) MergeLock: Out of Date",
        "Workspace files or Git state changed since this check ran. Click to re-check current changes.",
        "#d4a762",
      );
      return;
    }
    const unwatchedSuffix = freshnessUntracked ? " (Unwatched)" : "";
    const unwatchedNote = freshnessUntracked
      ? " Live file/ref watching is unavailable for this workspace layout; re-run before pushing."
      : "";
    if (result.verdict === "PASS" && !truncated) {
      setStatus(
        freshnessUntracked ? "$(question) MergeLock: Verified (Unwatched)" : "$(pass) MergeLock: Verified",
        (result.receipt
          ? "MergeLock verified the inspected diff. Click to view Ed25519 Integrity Certificate."
          : "MergeLock verified the inspected diff (0 findings). Click to view integrity summary.") +
          unwatchedNote,
        freshnessUntracked ? "#d4a762" : "#76ba90",
      );
      return;
    }
    if (result.verdict === "FAIL") {
      const blockCount = result.findings.filter((f) => f.severity === "block").length;
      const shownCount = blockCount > 0 ? blockCount : Math.max(1, result.findings.length);
      setStatus(
        `$(error) MergeLock: ${shownCount} Blocked${unwatchedSuffix}`,
        `MergeLock blocked ${shownCount} integrity finding(s). Click to view certificate.${unwatchedNote}`,
        "#ff736b",
        new vscode.ThemeColor("statusBarItem.errorBackground"),
      );
      return;
    }
    if (result.verdict === "HELD") {
      setStatus(
        `$(lock) MergeLock: Quota Held${unwatchedSuffix}`,
        (result.summary ?? "MergeLock validation quota reached (diff held, not evaluated). Click to view details.") +
          unwatchedNote,
        "#d4a762",
        new vscode.ThemeColor("statusBarItem.warningBackground"),
      );
      return;
    }
    setStatus(
      (truncated ? "$(warning) MergeLock: Partial Check" : "$(warning) MergeLock: Action Required") + unwatchedSuffix,
      (result.reason ?? "MergeLock requires attention on this diff. Click to view certificate.") + unwatchedNote,
      "#d4a762",
      new vscode.ThemeColor("statusBarItem.warningBackground"),
    );
  };
  const currentTrackedNodeModules = (): ReadonlySet<string> | undefined =>
    latestCertificate?.snapshot.gitVisibleNodeModules ?? cleanState?.snapshot.gitVisibleNodeModules;
  const markWorkspaceDirty = (affectedUri?: vscode.Uri, verifyAgainstSnapshot = false): void => {
    if (
      activeCheckWorkspaceRoot &&
      !verifyAgainstSnapshot &&
      (!affectedUri || uriTouchesRoot(affectedUri, activeCheckWorkspaceRoot))
    ) {
      workspaceMutatedDuringActiveCheck = true;
    }
    if (!latestCertificate && cleanState) {
      if (affectedUri && !uriTouchesRoot(affectedUri, cleanState.workspaceRoot)) return;
      if (
        verifyAgainstSnapshot &&
        cleanState.snapshot.complete &&
        !hasWorkspaceChangedSince(cleanState.workspaceRoot, cleanState.snapshot)
      ) {
        return;
      }
      const dirtyRoot = cleanState.workspaceRoot;
      const local = cleanState.local;
      if (local) diagnostics.clear();
      cleanState = null;
      closeFreshnessWatchers();
      const activeRoot = findGitWorkspaceRoot();
      if (activeAbortController === null && (!activeRoot || path.resolve(activeRoot) === path.resolve(dirtyRoot))) {
        setStatus(
          "$(history) MergeLock: Out of Date",
          "Workspace files or Git state changed. Click to re-check current changes.",
          "#d4a762",
        );
        if (local) statusBar.command = "mergelock.checkLocal";
      }
      return;
    }
    if (!latestCertificate || latestCertificate.stale) {
      return;
    }
    if (affectedUri && !uriTouchesRoot(affectedUri, latestCertificate.workspaceRoot)) {
      return;
    }
    if (
      verifyAgainstSnapshot &&
      latestCertificate.snapshot.complete &&
      !hasWorkspaceChangedSince(latestCertificate.workspaceRoot, latestCertificate.snapshot)
    ) {
      return;
    }
    latestCertificate = { ...latestCertificate, stale: true };
    diagnostics.clear();
    closeFreshnessWatchers();
    const activeRoot = findGitWorkspaceRoot();
    if (
      activeAbortController === null &&
      (!activeRoot || path.resolve(activeRoot) === path.resolve(latestCertificate.workspaceRoot))
    ) {
      applyStatusBarFromResult(
        latestCertificate.result,
        latestCertificate.truncatedLocalDiff === true,
        true,
        latestCertificate.freshnessUntracked === true,
      );
    }
    if (certificatePanel) {
      certificatePanel.title = "MergeLock Certificate (Out of Date)";
      certificatePanel.webview.html = renderCertificateHtml(latestCertificate);
    }
  };
  const attachFreshnessWatchersForRoot = (workspaceRoot: string): boolean => {
    closeFreshnessWatchers();
    const { gitDir, commonDir } = resolveGitDirs(workspaceRoot);
    if (!gitDir || !commonDir) {
      return false;
    }
    const resolvedWorktree = path.resolve(workspaceRoot);
    const gitWatchTargets = new Set<string>([path.resolve(gitDir), path.resolve(commonDir)]);
    const onWorktreeFsEvent = (_eventType: string, filename: string | Buffer | null): void => {
      const rel = typeof filename === "string" ? filename : filename ? filename.toString("utf8") : "";
      if (rel && isIgnoredWorktreeWatcherEvent(rel, currentTrackedNodeModules())) {
        return;
      }
      markWorkspaceDirty(undefined, true);
    };
    const onGitFsEvent = (_eventType: string, filename: string | Buffer | null): void => {
      const rel = typeof filename === "string" ? filename : filename ? filename.toString("utf8") : "";
      if (rel && isIgnoredGitMetadataWatcherEvent(rel)) {
        return;
      }
      markWorkspaceDirty(undefined, true);
    };
    try {
      const wtWatcher = fs.watch(resolvedWorktree, { recursive: true, persistent: false }, onWorktreeFsEvent);
      wtWatcher.on("error", () => markWorkspaceDirty());
      freshnessWatchers.push(wtWatcher);
      for (const gitTarget of gitWatchTargets) {
        if (gitTarget === resolvedWorktree) continue;
        const watcher = fs.watch(gitTarget, { recursive: true, persistent: false }, onGitFsEvent);
        watcher.on("error", () => markWorkspaceDirty());
        freshnessWatchers.push(watcher);
      }
      freshnessPollTimer = setInterval(() => {
        if (activeAbortController === null) {
          fireAndLog(verifyCertificateFreshnessAsync(), "freshnessPoll");
        }
      }, 450);
      freshnessPollTimer.unref?.();
      return true;
    } catch {
      closeFreshnessWatchers();
      return (
        typeof vscode.workspace.createFileSystemWatcher === "function" &&
        isPathInsideOpenWorkspaceFolders(gitDir) &&
        isPathInsideOpenWorkspaceFolders(commonDir)
      );
    }
  };
  const verifyCertificateFreshness = (): void => {
    if (
      latestCertificate &&
      !latestCertificate.stale &&
      latestCertificate.snapshot.complete &&
      hasWorkspaceChangedSince(latestCertificate.workspaceRoot, latestCertificate.snapshot)
    ) {
      markWorkspaceDirty();
      return;
    }
    if (
      !latestCertificate &&
      cleanState &&
      cleanState.snapshot.complete &&
      hasWorkspaceChangedSince(cleanState.workspaceRoot, cleanState.snapshot)
    ) {
      markWorkspaceDirty();
    }
  };
  const verifyCertificateFreshnessAsync = async (): Promise<void> => {
    if (freshnessScanInFlight || activeAbortController !== null) return;
    const cert = latestCertificate;
    if (cert && !cert.stale && cert.snapshot.complete) {
      freshnessScanInFlight = true;
      try {
        const changed = await hasWorkspaceChangedSinceAsync(cert.workspaceRoot, cert.snapshot);
        if (changed && latestCertificate === cert && !cert.stale && activeAbortController === null) {
          markWorkspaceDirty();
        }
      } finally {
        freshnessScanInFlight = false;
      }
      return;
    }
    const clean = cleanState;
    if (!cert && clean && clean.snapshot.complete) {
      freshnessScanInFlight = true;
      try {
        const changed = await hasWorkspaceChangedSinceAsync(clean.workspaceRoot, clean.snapshot);
        if (changed && cleanState === clean && activeAbortController === null) {
          markWorkspaceDirty();
        }
      } finally {
        freshnessScanInFlight = false;
      }
    }
  };
  const dispatchNextQueuedSave = (): void => {
    if (activeAbortController !== null) return;
    const nextEntry = pendingSaveTargets.entries().next();
    if (!nextEntry.done) {
      const [queuedKey, queued] = nextEntry.value;
      pendingSaveTargets.delete(queuedKey);
      fireAndLog(
        runIntegrityCheck({
          mode: "working-tree",
          interactive: false,
          preferredUri: queued.uri,
          expectedWorkspaceRoot: queued.workspaceRoot,
        }),
        "queuedCheckOnSave",
      );
    }
  };
  const refreshIdleStatusBar = async (): Promise<void> => {
    const gitRoot = findGitWorkspaceRoot();
    if (!gitRoot) {
      clearLatestCertificateState();
      statusBar.hide();
      return;
    }
    const key = await getStoredApiKey();
    if (activeAbortController) return;
    if (cleanState?.local && path.resolve(cleanState.workspaceRoot) === path.resolve(gitRoot)) {
      verifyCertificateFreshness();
      if (cleanState?.local) {
        setStatus(cleanState.local.label, cleanState.local.detail);
        statusBar.command = "mergelock.checkLocal";
        statusBar.show();
      }
      return;
    }
    if (!key) {
      clearLatestCertificateState();
      setStatus("$(search) MergeLock: Check Locally", "Check saved Git changes for common test issues. No key or upload.");
      statusBar.command = "mergelock.checkLocal";
      statusBar.show();
      return;
    }
    verifyCertificateFreshness();
    if (latestCertificate && path.resolve(latestCertificate.workspaceRoot) === path.resolve(gitRoot)) {
      applyStatusBarFromResult(
        latestCertificate.result,
        latestCertificate.truncatedLocalDiff === true,
        latestCertificate.stale === true,
        latestCertificate.freshnessUntracked === true,
      );
      statusBar.show();
      return;
    }
    if (cleanState && path.resolve(cleanState.workspaceRoot) === path.resolve(gitRoot)) {
      setStatus("$(shield) MergeLock: Clean", "No uncommitted, staged, or untracked Git changes in scope.");
      statusBar.show();
      return;
    }
    setStatus("$(shield) MergeLock: Ready", "MergeLock pre-push integrity shield is ready. Click to run a diff check.");
    statusBar.show();
  };
  const openOrRevealCertificatePanel = (cert: LatestCertificateState): void => {
    const html = renderCertificateHtml(cert);
    const panelTitle = cert.stale
      ? "MergeLock Certificate (Out of Date)"
      : cert.freshnessUntracked
        ? `MergeLock Certificate (${cert.result.verdict}, Unwatched)`
        : `MergeLock Certificate (${cert.result.verdict})`;
    if (certificatePanel) {
      certificatePanel.title = panelTitle;
      certificatePanel.webview.html = html;
      certificatePanel.reveal(vscode.ViewColumn.Beside, true);
      return;
    }
    certificatePanel = vscode.window.createWebviewPanel(
      "mergelockCertificate",
      panelTitle,
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: false, enableCommandUris: false, localResourceRoots: [] },
    );
    certificatePanel.webview.html = html;
    certificatePanel.onDidDispose(
      () => {
        certificatePanel = null;
      },
      null,
      context.subscriptions,
    );
  };
  const promptConnectKeyFlow = async (): Promise<boolean> => {
    const choice = await vscode.window.showQuickPick(
      [
        { label: "$(key) Enter MergeLock API Key (mlk_...)", description: "Stored via editor SecretStorage", detail: "Connect an existing mlk_ validation key (storage and persistence managed by the editor, never settings.json).", id: "enter_key" as const },
        { label: "$(globe) Claim 1-Click Workspace Key (/welcome)", description: "mergelock.darkvectorcognition.ai/welcome", detail: "Sign in with GitHub to issue or rotate your workspace mlk_ key in one click.", id: "claim_welcome_key" as const },
        { label: "$(github) Install Free MergeLock GitHub App", description: "0-quota public OSS + 25 lifetime Starter checks", detail: "Install on GitHub for PR integrity checks and claim an mlk_ workspace key.", id: "install_app" as const },
        { label: "$(book) Open MergeLock Documentation", description: "darkvectorcognition.ai/mergelock", detail: "Read setup instructions, receipt verification docs, and plan allowances.", id: "open_docs" as const },
      ],
      {
        title: "MergeLock: Connect Clearinghouse Notary",
        placeHolder: "Choose how to connect MergeLock (0 LLMs · 0 raw diffs stored)",
      },
    );
    if (!choice) return false;
    if (choice.id === "claim_welcome_key") { await vscode.env.openExternal(vscode.Uri.parse(WELCOME_KEY_URL)); return false; }
    if (choice.id === "install_app") { await vscode.env.openExternal(vscode.Uri.parse(GITHUB_APP_INSTALL_URL)); return false; }
    if (choice.id === "open_docs") { await vscode.env.openExternal(vscode.Uri.parse(PRODUCT_PAGE_URL)); return false; }
    return await setApiKeyCommand();
  };
  const setApiKeyCommand = async (): Promise<boolean> => {
    const input = await vscode.window.showInputBox({
      title: "MergeLock: Set Workspace API Key",
      prompt: "Paste your MergeLock Bearer API key (mlk_...). Stored via editor SecretStorage, never settings.json.",
      placeHolder: "mlk_...", password: true, ignoreFocusOut: true,
      validateInput: (val: string) => { try { normalizeApiKey(val); return null; } catch (err) { return err instanceof Error ? err.message : "Invalid mlk_ key"; } },
    });
    if (input === undefined) return false;
    const normalized = normalizeApiKey(input);
    cancelActiveCheck();
    clearLatestCertificateState();
    try {
      await context.secrets.store(SECRET_API_KEY_ID, normalized);
      lastKnownApiKey = normalized;
    } catch (err) {
      logError("setApiKeyStore", err);
      await refreshIdleStatusBar().catch((refreshErr) => logError("setApiKeyRefresh", refreshErr));
      const detail = err instanceof Error ? err.message : "SecretStorage rejected key save.";
      fireAndLog(vscode.window.showErrorMessage(`MergeLock could not save API key in editor SecretStorage: ${detail}`), "setApiKeyError");
      return false;
    }
    await refreshIdleStatusBar();
    fireAndLog(vscode.window.showInformationMessage("MergeLock API key saved in editor SecretStorage."), "infoMessage");
    return true;
  };
  const clearApiKeyCommand = async (): Promise<void> => {
    cancelActiveCheck();
    clearLatestCertificateState();
    try {
      await context.secrets.delete(SECRET_API_KEY_ID);
      lastKnownApiKey = null;
    } catch (err) {
      logError("clearApiKeyDelete", err);
      await refreshIdleStatusBar().catch((refreshErr) => logError("clearApiKeyRefresh", refreshErr));
      const detail = err instanceof Error ? err.message : "SecretStorage rejected key removal.";
      fireAndLog(vscode.window.showErrorMessage(`MergeLock could not clear API key from editor SecretStorage: ${detail}`), "clearApiKeyError");
      return;
    }
    await refreshIdleStatusBar();
    fireAndLog(vscode.window.showInformationMessage("MergeLock API key cleared from editor SecretStorage."), "infoMessage");
  };
  const runIntegrityCheck = async (params: {
    mode: "working-tree" | "branch";
    interactive: boolean;
    localOnly?: boolean;
    preferredUri?: vscode.Uri;
    expectedWorkspaceRoot?: string;
  }): Promise<void> => {
    let workspaceRoot: string | null;
    if (params.expectedWorkspaceRoot !== undefined) {
      if (!isWorkspaceRootStillOpen(params.expectedWorkspaceRoot) || !folderHasGit(params.expectedWorkspaceRoot)) {
        return;
      }
      workspaceRoot = params.expectedWorkspaceRoot;
    } else {
      workspaceRoot = findGitWorkspaceRoot(params.preferredUri);
    }
    if (!workspaceRoot) {
      if (params.interactive) {
        fireAndLog(
          vscode.window.showWarningMessage(
            "MergeLock requires an open folder containing a Git repository (.git).",
          ),
          "noGitWarning",
        );
      }
      return;
    }
    let apiKey = params.localOnly ? null : await getStoredApiKey();
    if (!apiKey && (!params.interactive || params.mode === "branch")) {
      if (!params.interactive) {
        await refreshIdleStatusBar();
        return;
      }
      const connected = await promptConnectKeyFlow();
      if (!connected) return;
      apiKey = await getStoredApiKey();
      if (!apiKey) return;
    }
    let settings: ValidatedSettings;
    try {
      settings = apiKey ? readValidatedSettings(vscode.Uri.file(workspaceRoot)) : validateSettings({});
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Invalid MergeLock configuration.";
      logError("settingsValidation", err);
      if (params.interactive) {
        fireAndLog(vscode.window.showErrorMessage(msg), "errorMessage");
      }
      return;
    }
    if (!params.interactive && !settings.checkOnSave) {
      return;
    }
    if (params.expectedWorkspaceRoot !== undefined && !isWorkspaceRootStillOpen(params.expectedWorkspaceRoot)) {
      return;
    }
    // Monotonic generation + AbortController prevent an older check from overwriting a newer check.
    const myGeneration = ++activeGeneration;
    closeFreshnessWatchers();
    if (activeAbortController) {
      activeAbortController.abort();
    }
    const controller = new AbortController();
    activeAbortController = controller;
    activeCheckWorkspaceRoot = workspaceRoot;
    activeCheckApiKey = apiKey;
    workspaceMutatedDuringActiveCheck = false;
    const releaseActiveCheckIfCurrent = (): void => {
      if (activeAbortController === controller) {
        activeAbortController = null;
        activeCheckWorkspaceRoot = null;
        activeCheckApiKey = null;
        dispatchNextQueuedSave();
      }
    };
    setStatus("$(sync~spin) MergeLock: Checking...");
    statusBar.show();
    const scopeLabel = params.mode === "branch" ? `Branch vs ${settings.baseRef}` : "Uncommitted & Staged";
    try {
      const preCaptureSnapshot = snapshotWorkspaceState(workspaceRoot);
      const capture =
        params.mode === "branch"
          ? await captureBranchDiff(workspaceRoot, settings.baseRef)
          : await captureWorkingTreeDiff(workspaceRoot);
      if (myGeneration !== activeGeneration) {
        return;
      }
      // Re-verify workspace presence and automatic-check consent immediately after Git capture
      // (before transmitting any diff over the network).
      if (!isWorkspaceRootStillOpen(workspaceRoot) || !folderHasGit(workspaceRoot)) {
        clearLatestCertificateState();
        await refreshIdleStatusBar();
        return;
      }
      if (!params.interactive) {
        const postCaptureSettings = readValidatedSettings(vscode.Uri.file(workspaceRoot));
        if (!postCaptureSettings.checkOnSave) {
          await refreshIdleStatusBar();
          return;
        }
      }
      if (!apiKey) {
        // Keep the last connected result as an explicitly unwatched snapshot.
        const previous = latestCertificate ?? previousRemote;
        clearLatestCertificateState();
        if (previous && previous.workspaceRoot === workspaceRoot) {
          previousRemote = { ...previous, freshnessUntracked: true, scopeLabel: previous.scopeLabel.startsWith("Previous remote")
            ? previous.scopeLabel : "Previous remote check: " + previous.scopeLabel };
        }
        statusBar.command = "mergelock.checkLocal";
        if (workspaceMutatedDuringActiveCheck ||
            (preCaptureSnapshot.complete && hasWorkspaceChangedSince(workspaceRoot, preCaptureSnapshot))) {
          setStatus("$(history) MergeLock: Out of Date", "Changes detected during the local check. Click to retry.");
          statusBar.command = "mergelock.checkLocal";
          return;
        }
        const { findings, files, partial } = checkLocally(capture);
        const first = findings[0];
        const summary = first ? findings.length + (findings.length === 1 ? " warning" : " warnings")
          : !capture.diff.trim() && !partial ? "No saved changes"
          : !files ? "No supported test changes" : "No matches in " + files + (files === 1 ? " test file" : " test files");
        const note = first ? first.file + ":" + first.line + " " + first.message + " See Problems."
          : "Checks common test removals, skips and constant assertions in saved Git changes.";
        const watched = preCaptureSnapshot.complete && attachFreshnessWatchersForRoot(workspaceRoot);
        const label = (first || partial ? "$(warning)" : "$(search)") + " MergeLock: Local " + (partial ? "(partial) " : "") + summary;
        const detail = "MergeLock local check. " + summary + ". " + note +
          (partial ? " Partial results. Some changes or warnings were omitted." : "") +
          (watched ? "" : " Snapshot only. Run again after edits.");
        cleanState = { workspaceRoot, snapshot: preCaptureSnapshot, local: { label, detail } };
        for (const entry of mapFindingsToDiagnostics(workspaceRoot, findings).values()) {
          diagnostics.set(entry.uri, entry.diagnostics);
        }
        setStatus(label, detail);
        statusBar.command = "mergelock.checkLocal";
        fireAndLog(first || partial ? vscode.window.showWarningMessage(detail) : vscode.window.showInformationMessage(detail), "localCheck");
        return;
      }
      if (capture.diff.trim().length === 0 && !capture.truncated) {
        clearLatestCertificateState();
        const emptyBranchHeadMoved =
          params.mode === "branch" &&
          typeof capture.headSha === "string" &&
          capture.headSha.length > 0 &&
          resolveCurrentHeadCommitSha(workspaceRoot) !== capture.headSha;
        const mutatedDuringCapture =
          workspaceMutatedDuringActiveCheck ||
          emptyBranchHeadMoved ||
          (preCaptureSnapshot.complete && hasWorkspaceChangedSince(workspaceRoot, preCaptureSnapshot));
        if (mutatedDuringCapture) {
          releaseActiveCheckIfCurrent();
          setStatus(
            "$(history) MergeLock: Out of Date",
            "Workspace files or Git state changed while checking. Click to re-check current changes.",
            "#d4a762",
          );
          return;
        }
        const canWatchClean = preCaptureSnapshot.complete && attachFreshnessWatchersForRoot(workspaceRoot);
        releaseActiveCheckIfCurrent();
        if (!canWatchClean) {
          closeFreshnessWatchers();
          setStatus(
            "$(question) MergeLock: Clean (Unwatched)",
            "No Git diff changes found at capture time, and baseline/live watching is unavailable. Re-check before pushing.",
            "#d4a762",
          );
        } else {
          cleanState = { workspaceRoot, snapshot: preCaptureSnapshot };
          setStatus("$(shield) MergeLock: Clean", "No uncommitted, staged, or untracked Git changes in scope.");
        }
        if (params.interactive) {
          const scopeText =
            params.mode === "branch" ? `against ${settings.baseRef}` : "in uncommitted, staged, or untracked files";
          fireAndLog(vscode.window.showInformationMessage(`MergeLock: No Git diff changes found ${scopeText}.`), "cleanDiffMessage");
        }
        return;
      }
      const partialDetail =
        capture.partialReasons.length > 0
          ? capture.partialReasons.join(" ")
          : "Local diff was partially captured before transmission.";
      let result: EvaluateDiffResult;
      if (capture.diff.trim().length === 0 || capture.incompleteHunk === true) {
        const incompleteReason = `${partialDetail} Stage or commit smaller changes so MergeLock can inspect the complete unified diff.`;
        result = {
          verdict: "ACTION_REQUIRED", evaluated: false, quotaExceeded: false, consumesQuota: false, docsOnly: false,
          oversized: capture.incompleteHunk === true, plan: null, quotaWindow: null, used: null, monthlyLimit: null,
          repoLimit: null, changedFiles: 0, durationMs: null, findingCount: 0, findings: [],
          reason: incompleteReason, summary: incompleteReason, upgradeUrl: null, receiptId: null, vaultUrl: null,
          attestationLocked: false, receipt: null, checkedAt: new Date().toISOString(),
        };
      } else {
        const ideName = vscode.env.appName || "vscode";
        const evaluated = await evaluateDiff({
          endpointUrl: settings.endpointUrl,
          apiKey,
          diff: capture.diff,
          repoName: capture.repoName,
          headSha: capture.headSha,
          userAgent: `mergelock-vscode/1.1.0 (${ideName}; vscode)`,
          signal: controller.signal,
        });
        if (myGeneration !== activeGeneration) {
          return;
        }
        if (capture.truncated && evaluated.verdict === "PASS") {
          const partialNote = `${partialDetail} The inspected portion had 0 findings, and omitted paths or changes were not verified.`;
          result = {
            ...evaluated,
            verdict: "ACTION_REQUIRED",
            reason: evaluated.reason ? `${evaluated.reason} ${partialNote}` : partialNote,
          };
        } else {
          result = evaluated;
        }
      }
      const canWatchFreshness = preCaptureSnapshot.complete && attachFreshnessWatchersForRoot(workspaceRoot);
      const freshnessUntracked = !canWatchFreshness;
      const branchHeadMoved =
        params.mode === "branch" &&
        typeof capture.headSha === "string" &&
        capture.headSha.length > 0 &&
        resolveCurrentHeadCommitSha(workspaceRoot) !== capture.headSha;
      const becameStale =
        workspaceMutatedDuringActiveCheck ||
        branchHeadMoved ||
        (preCaptureSnapshot.complete && hasWorkspaceChangedSince(workspaceRoot, preCaptureSnapshot));
      if (becameStale || freshnessUntracked) {
        closeFreshnessWatchers();
      }
      diagnostics.clear();
      if (!becameStale) {
        const groupedDiagnostics = mapFindingsToDiagnostics(workspaceRoot, result.findings);
        for (const entry of groupedDiagnostics.values()) {
          diagnostics.set(entry.uri, entry.diagnostics);
        }
      }
      cleanState = null;
      previousRemote = null;
      latestCertificate = {
        result,
        scopeLabel,
        repoName: capture.repoName,
        checkMode: params.mode,
        truncatedLocalDiff: capture.truncated,
        partialReasons: capture.partialReasons,
        stale: becameStale,
        freshnessUntracked,
        workspaceRoot,
        snapshot: preCaptureSnapshot,
      };
      applyStatusBarFromResult(result, capture.truncated, becameStale, freshnessUntracked);
      if (certificatePanel) {
        certificatePanel.title = becameStale
          ? "MergeLock Certificate (Out of Date)"
          : freshnessUntracked
            ? `MergeLock Certificate (${result.verdict}, Unwatched)`
            : `MergeLock Certificate (${result.verdict})`;
        certificatePanel.webview.html = renderCertificateHtml(latestCertificate);
      }
      // Release active check state BEFORE presenting non-blocking notifications so an open
      // notification never blocks staleness updates or subsequent checkOnSave runs.
      releaseActiveCheckIfCurrent();
      if (result.verdict === "HELD" && params.interactive) {
        const isTeamPlan = result.plan === "team" || result.plan === "audit_vault";
        const isProPlan = result.plan === "pro" || result.plan === "workspace";
        const upgradeBtn = isTeamPlan
          ? "Manage Audit Vault Subscription"
          : isProPlan
            ? "Upgrade to Audit Vault ($99/mo)"
            : "Upgrade to Workspace ($15/mo)";
        const fallbackUrl = isTeamPlan
          ? WELCOME_KEY_URL
          : isProPlan
            ? DEFAULT_UPGRADE_TEAM_URL
            : DEFAULT_UPGRADE_PRO_URL;
        fireAndLog(
          Promise.resolve(vscode.window.showWarningMessage(result.summary ?? "MergeLock validation allowance reached (check HELD).", upgradeBtn, "View Certificate")).then((action) => {
            if (action === upgradeBtn) return vscode.env.openExternal(vscode.Uri.parse(result.upgradeUrl ?? fallbackUrl));
            if (action === "View Certificate" && latestCertificate) openOrRevealCertificatePanel(latestCertificate);
            return undefined;
          }),
          "heldWarningPrompt",
        );
      } else if (result.verdict === "FAIL" && params.interactive) {
        fireAndLog(
          Promise.resolve(vscode.window.showWarningMessage(`MergeLock blocked ${result.findings.length} finding(s). Review the Problems tab before git push.`, "View Certificate", "Show Problems")).then((action) => {
            if (action === "View Certificate" && latestCertificate) { openOrRevealCertificatePanel(latestCertificate); return undefined; }
            if (action === "Show Problems") return vscode.commands.executeCommand("workbench.actions.view.problems");
            return undefined;
          }),
          "failWarningPrompt",
        );
      } else if (capture.truncated && params.interactive) {
        fireAndLog(
          Promise.resolve(vscode.window.showWarningMessage(`${partialDetail} Omitted changes were not verified.`, "View Certificate")).then((action) => {
            if (action === "View Certificate" && latestCertificate) openOrRevealCertificatePanel(latestCertificate);
            return undefined;
          }),
          "partialWarningPrompt",
        );
      }
    } catch (err) {
      if (myGeneration !== activeGeneration) {
        return;
      }
      logError("runIntegrityCheck", err);
      clearLatestCertificateState();
      releaseActiveCheckIfCurrent();
      if (err instanceof MergeLockClientError && err.code === "AUTH_ERROR") {
        setStatus("$(key) MergeLock: Invalid Key", err.message, "#ff736b", new vscode.ThemeColor("statusBarItem.errorBackground"));
        if (params.interactive) {
          fireAndLog(
            Promise.resolve(vscode.window.showErrorMessage(err.message, "Set API Key")).then((choice) =>
              choice === "Set API Key" ? setApiKeyCommand() : undefined,
            ),
            "authErrorPrompt",
          );
        }
        return;
      }
      const message = err instanceof Error ? err.message : "MergeLock check failed.";
      setStatus("$(warning) MergeLock: Check Error", message, "#d4a762");
      if (params.interactive) fireAndLog(vscode.window.showErrorMessage(message), "showError");
    } finally {
      releaseActiveCheckIfCurrent();
    }
  };
  const handleStatusBarClick = async (): Promise<void> => {
    const key = await getStoredApiKey();
    if (!key) {
      await runIntegrityCheck({ mode: "working-tree", interactive: true, localOnly: true });
      return;
    }
    verifyCertificateFreshness();
    const activeRoot = findGitWorkspaceRoot();
    const certMatchesRoot =
      latestCertificate !== null &&
      activeRoot !== null &&
      path.resolve(latestCertificate.workspaceRoot) === path.resolve(activeRoot);
    if (
      certMatchesRoot &&
      latestCertificate &&
      !latestCertificate.stale &&
      !latestCertificate.freshnessUntracked
    ) {
      openOrRevealCertificatePanel(latestCertificate);
      return;
    }
    const items: Array<{ label: string; description: string; id: "working-tree" | "branch" | "view-stale" }> = [
      { label: "$(diff) Check Uncommitted & Staged Diff", description: "git diff --cached + working tree + untracked files", id: "working-tree" },
      { label: "$(git-pull-request) Check Branch Diff Against Base", description: "git diff <baseRef>...HEAD", id: "branch" },
    ];
    if (certMatchesRoot && latestCertificate?.stale) {
      items.push({ label: "$(history) View Previous Certificate (Out of Date)", description: "Workspace changed since this check ran", id: "view-stale" });
    } else if (certMatchesRoot && latestCertificate?.freshnessUntracked) {
      items.push({ label: "$(question) View Latest Certificate (Unwatched)", description: "Live file watching unavailable for this workspace layout", id: "view-stale" });
    }
    const picked = await vscode.window.showQuickPick(items, {
      title: "MergeLock Pre-Push Integrity Check",
      placeHolder:
        certMatchesRoot && latestCertificate?.stale
          ? "Workspace changed since last check. Re-check current changes or inspect previous result:"
          : certMatchesRoot && latestCertificate?.freshnessUntracked
            ? "Live watching unavailable. Re-check current changes or inspect latest certificate:"
            : "Select a diff scope to verify",
    });
    if (!picked) return;
    if (picked.id === "view-stale" && latestCertificate) {
      openOrRevealCertificatePanel(latestCertificate);
      return;
    }
    if (picked.id === "working-tree" || picked.id === "branch") {
      await runIntegrityCheck({ mode: picked.id, interactive: true });
    }
  };
  context.subscriptions.push(
    output,
    diagnostics,
    statusBar,
    {
      dispose: () => {
        closeFreshnessWatchers();
        clearPendingSaveQueue();
        if (activeAbortController) {
          activeAbortController.abort();
          activeAbortController = null;
        }
      },
    },
    vscode.commands.registerCommand(STATUS_BAR_CLICK_COMMAND, () =>
      handleStatusBarClick().catch((err) => logError("statusBarClick", err)),
    ),
    vscode.commands.registerCommand("mergelock.checkLocal", () =>
      runIntegrityCheck({ mode: "working-tree", interactive: true, localOnly: true }).catch((err) => logError("checkLocal", err)),
    ),
    vscode.commands.registerCommand("mergelock.checkDiff", () =>
      runIntegrityCheck({ mode: "working-tree", interactive: true }).catch((err) => logError("checkDiff", err)),
    ),
    vscode.commands.registerCommand("mergelock.checkBranchDiff", () =>
      runIntegrityCheck({ mode: "branch", interactive: true }).catch((err) => logError("checkBranchDiff", err)),
    ),
    vscode.commands.registerCommand("mergelock.setApiKey", () =>
      setApiKeyCommand().catch((err) => {
        logError("setApiKey", err);
        return false;
      }),
    ),
    vscode.commands.registerCommand("mergelock.clearApiKey", () =>
      clearApiKeyCommand().catch((err) => logError("clearApiKey", err)),
    ),
    vscode.commands.registerCommand("mergelock.showCertificate", () => {
      verifyCertificateFreshness();
      if (latestCertificate) {
        openOrRevealCertificatePanel(latestCertificate);
        return;
      }
      if (previousRemote && findGitWorkspaceRoot() === previousRemote.workspaceRoot) {
        openOrRevealCertificatePanel(previousRemote);
        return;
      }
      fireAndLog(vscode.window.showInformationMessage(
        "No connected result is available. Local checks do not issue certificates. Connected checks require a workspace key.",
      ), "showCertificatePrompt");
    }),
    vscode.commands.registerCommand("mergelock.reportFeedback", () => {
      const receiptId =
        latestCertificate?.result.receiptId ?? latestCertificate?.result.receipt?.receipt_id ?? null;
      const url = buildFeedbackUrl(receiptId);
      fireAndLog(vscode.env.openExternal(vscode.Uri.parse(url)), "reportFeedback");
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (doc.isUntitled || doc.uri.scheme !== "file") {
        return;
      }
      // Mark any prior certificate out of date immediately, even when automatic checks are off.
      markWorkspaceDirty(doc.uri);
      const cfg = vscode.workspace.getConfiguration("mergelock", doc.uri);
      if (!readUserCheckOnSave(cfg)) {
        return;
      }
      const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
      if (!folder || !folderHasGit(folder.uri.fsPath)) {
        return;
      }
      const savedWorkspaceRoot = folder.uri.fsPath;
      const relDocPath = path.relative(savedWorkspaceRoot, doc.uri.fsPath);
      if (
        relDocPath.length === 0 ||
        relDocPath === ".." ||
        relDocPath.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relDocPath) ||
        !isAutoCheckEligiblePath(relDocPath, true)
      ) {
        return;
      }
      const rootKey = path.resolve(savedWorkspaceRoot);
      const existingTimer = saveDebounceTimers.get(rootKey);
      if (existingTimer) {
        clearTimeout(existingTimer);
      }
      const timer = setTimeout(() => {
        saveDebounceTimers.delete(rootKey);
        if (!isWorkspaceRootStillOpen(savedWorkspaceRoot)) {
          return;
        }
        const latestCfg = vscode.workspace.getConfiguration("mergelock", vscode.Uri.file(savedWorkspaceRoot));
        if (!readUserCheckOnSave(latestCfg)) {
          return;
        }
        // Queue per repository rather than drop or abort when any check (manual or queued) is active.
        if (activeAbortController !== null) {
          pendingSaveTargets.set(rootKey, { uri: doc.uri, workspaceRoot: savedWorkspaceRoot });
          return;
        }
        fireAndLog(
          runIntegrityCheck({
            mode: "working-tree",
            interactive: false,
            preferredUri: doc.uri,
            expectedWorkspaceRoot: savedWorkspaceRoot,
          }),
          "checkOnSave",
        );
      }, SAVE_DEBOUNCE_MS);
      saveDebounceTimers.set(rootKey, timer);
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      for (const [rootKey, pending] of pendingSaveTargets.entries()) {
        if (!isWorkspaceRootStillOpen(pending.workspaceRoot)) {
          pendingSaveTargets.delete(rootKey);
        }
      }
      for (const [rootKey] of saveDebounceTimers.entries()) {
        if (!isWorkspaceRootStillOpen(rootKey)) {
          clearPendingSaveForRoot(rootKey);
        }
      }
      if (previousRemote && !isWorkspaceRootStillOpen(previousRemote.workspaceRoot)) clearLatestCertificateState();
      if (latestCertificate && !isWorkspaceRootStillOpen(latestCertificate.workspaceRoot)) {
        clearLatestCertificateState();
      }
      if (cleanState && !isWorkspaceRootStillOpen(cleanState.workspaceRoot)) {
        if (cleanState.local) diagnostics.clear();
        cleanState = null;
        closeFreshnessWatchers();
      }
      if (activeCheckWorkspaceRoot && !isWorkspaceRootStillOpen(activeCheckWorkspaceRoot)) {
        cancelActiveCheck(false);
        clearLatestCertificateState();
        dispatchNextQueuedSave();
      }
      fireAndLog(refreshIdleStatusBar(), "workspaceFoldersChanged");
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("mergelock")) {
        warnedWorkspaceEndpointOverride = false;
        warnedWorkspaceCheckOnSaveOverride = false;
        cancelActiveCheck();
        clearLatestCertificateState();
        fireAndLog(refreshIdleStatusBar(), "configChanged");
      }
    }),
    context.secrets.onDidChange((event) => {
      if (event.key === SECRET_API_KEY_ID) {
        fireAndLog(
          (async () => {
            const raw = await context.secrets.get(SECRET_API_KEY_ID);
            const nextKey = !raw || raw.trim().length === 0 ? null : raw.trim();
            const keyChanged =
              nextKey !== lastKnownApiKey || (activeAbortController !== null && nextKey !== activeCheckApiKey);
            lastKnownApiKey = nextKey;
            if (keyChanged) {
              cancelActiveCheck();
              clearLatestCertificateState();
            }
            await refreshIdleStatusBar();
          })(),
          "secretChanged",
        );
      }
    }),
  );
  if (typeof vscode.window.onDidChangeActiveTextEditor === "function") {
    context.subscriptions.push(
      vscode.window.onDidChangeActiveTextEditor(() => {
        if (activeAbortController === null) {
          fireAndLog(refreshIdleStatusBar(), "activeEditorChanged");
        }
      }),
    );
  }
  if (typeof vscode.workspace.onDidChangeTextDocument === "function") {
    context.subscriptions.push(
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (event.document.isUntitled || event.document.uri.scheme !== "file") return;
        if (Array.isArray(event.contentChanges) && event.contentChanges.length === 0) return;
        markWorkspaceDirty(event.document.uri);
      }),
    );
  }
  if (typeof vscode.workspace.onDidCreateFiles === "function") {
    context.subscriptions.push(
      vscode.workspace.onDidCreateFiles((event) => {
        for (const uri of event.files) markWorkspaceDirty(uri);
      }),
    );
  }
  if (typeof vscode.workspace.onDidDeleteFiles === "function") {
    context.subscriptions.push(
      vscode.workspace.onDidDeleteFiles((event) => {
        for (const uri of event.files) markWorkspaceDirty(uri);
      }),
    );
  }
  if (typeof vscode.workspace.onDidRenameFiles === "function") {
    context.subscriptions.push(
      vscode.workspace.onDidRenameFiles((event) => {
        for (const entry of event.files) {
          markWorkspaceDirty(entry.oldUri);
          markWorkspaceDirty(entry.newUri);
        }
      }),
    );
  }
  if (typeof vscode.workspace.createFileSystemWatcher === "function") {
    const onWatcherUri = (uri: vscode.Uri): void => {
      if (isIgnoredEditorWatcherUri(uri.fsPath, (currentTrackedNodeModules()?.size ?? 0) > 0)) return;
      markWorkspaceDirty(uri, true);
    };
    const treeWatcher = vscode.workspace.createFileSystemWatcher("**/*");
    context.subscriptions.push(
      treeWatcher,
      treeWatcher.onDidCreate(onWatcherUri),
      treeWatcher.onDidChange(onWatcherUri),
      treeWatcher.onDidDelete(onWatcherUri),
    );
  }
  const winWithFocus = vscode.window as unknown as {
    onDidChangeWindowState?: (listener: (state: { focused: boolean }) => void) => vscode.Disposable;
  };
  if (typeof winWithFocus.onDidChangeWindowState === "function") {
    context.subscriptions.push(
      winWithFocus.onDidChangeWindowState((state) => {
        if (state.focused && activeAbortController === null) {
          fireAndLog(verifyCertificateFreshnessAsync(), "windowFocusFreshness");
        }
      }),
    );
  }
  fireAndLog(refreshIdleStatusBar(), "initialStatusBar");
}
export function deactivate(): void {
  // Disposables registered in context.subscriptions clean up timers, requests, and UI items.
}
