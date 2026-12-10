import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { exec as execCb } from "child_process";
import { existsSync, readFileSync, realpathSync } from "fs";
import { lstat, mkdtemp, open, readdir, readFile, rm, stat, utimes, writeFile } from "fs/promises";
import { homedir, tmpdir } from "os";
import { dirname, isAbsolute, join, relative, resolve } from "path";
import { promisify } from "util";

const execAsync = promisify(execCb);

const STORE_REF = "refs/pi-rewind/store";
const STATUS_KEY = "rewind";
const FORK_PREFERENCE_SOURCE_ALLOWLIST = new Set(["fork-from-first"]);
const CHECKPOINT_SOURCE_ALLOWLIST = new Set(["pi-custom-compaction"]);
const LEGACY_ZERO_SHA = "0000000000000000000000000000000000000000";
const RETENTION_SWEEP_THRESHOLD = 50;
const RETENTION_VERSION = 2;
const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const SNAPSHOT_CONFIG_PATTERN = "^(core\\.(autocrlf|eol|safecrlf|attributesfile|filemode|symlinks|ignorecase|precomposeunicode)|filter\\.)";
// A reused index is exact only if git's stat check sees every write, so force its
// strictest form and turn off fsmonitor, which skips it. None of these change what git stores.
const SNAPSHOT_GIT =
  "git -c core.trustctime=true -c core.checkStat=default -c core.ignoreStat=false -c core.fsmonitor=false";
const LIST_MAX_BUFFER = 512 * 1024 * 1024;
// NTFS change times follow a coarse, adjustable clock, so a change this close before a
// capture counts as after it.
const CHANGE_TIME_MARGIN_NS = 1_000_000_000n;

class UnsupportedSubmoduleStateError extends Error {}

type ExecFn = (cmd: string, args: string[]) => Promise<{ stdout: string; stderr: string; code: number }>;

type GitExecResult = Awaited<ReturnType<ExecFn>>;

type BindingTuple = [entryId: string, snapshotIndex: number];

interface RewindSettings {
  rewind?: {
    silentCheckpoints?: boolean;
    retention?: {
      maxSnapshots?: number;
      maxAgeDays?: number;
      pinLabeledEntries?: boolean;
      startupBudgetMs?: number;
    };
  };
}

type RewindRetentionSettings = NonNullable<NonNullable<RewindSettings["rewind"]>["retention"]>;

interface RewindTurnData {
  v: 2;
  snapshots: string[];
  bindings: BindingTuple[];
}

interface RewindOpData {
  v: 2;
  snapshots: string[];
  bindings?: BindingTuple[];
  current?: number;
  undo?: number;
}

interface RewindForkPendingData {
  v: 2;
  current: string;
  undo?: string;
}

interface ActivePromptCollector {
  snapshots: string[];
  bindings: BindingTuple[];
  promptText?: string;
  pendingUserCommitSha?: string;
  /** Branch length at turn_start; only user entries appended after it belong to this run. */
  startBranchLength: number;
}

interface ExactState {
  commitSha: string;
  treeSha: string;
}

interface GitlinkEntry {
  path: string;
  commitSha: string;
}

interface SnapshotIndex {
  root: string;
  dir: string;
  ignoreCase?: boolean;
  externalAttributeFiles?: string[];
  conversionInputs?: string;
  // Windows only: the last capture's entries, and change times read when it started.
  changeTime?: bigint;
  entries?: SnapshotIndexListing["entries"];
  changeTimes?: Map<string, bigint>;
}

interface SnapshotIndexListing {
  entries: Array<{ record: string; path: string; ctimeSec: number; mtimeSec: number; size: number }>;
  conversionInputs: string;
}

interface ActiveBranchState {
  currentCommitSha?: string;
  currentTreeSha?: string;
  undoCommitSha?: string;
}

interface PendingResultingState {
  currentCommitSha: string;
  undoCommitSha?: string;
}

interface ParsedLedgerReference {
  commitSha: string;
  entryId?: string;
  timestamp: number;
  kind: "binding" | "current" | "undo";
}

interface ParsedSessionLedger {
  sessionFile: string;
  sessionId?: string;
  cwd?: string;
  parentSession?: string;
  entryToCommit: Map<string, string>;
  labeledEntryIds: Set<string>;
  references: ParsedLedgerReference[];
  latestCurrentCommitSha?: string;
  latestUndoCommitSha?: string;
  latestForkPending?: RewindForkPendingData;
}

interface SessionLikeMessageEntry {
  type: "message";
  id: string;
  parentId: string | null;
  timestamp: string;
  message: {
    role: string;
    timestamp?: number;
    content?: unknown;
  };
}

interface SessionLikeCustomEntry {
  type: "custom";
  id: string;
  parentId: string | null;
  timestamp: string;
  customType: string;
  data?: unknown;
}

interface SessionLikeLabelEntry {
  type: "label";
  targetId: string;
  label?: string;
}

interface SessionLikeBranchSummaryEntry {
  type: "branch_summary";
  id: string;
}

interface SessionLikeGenericEntry {
  type: string;
  id?: string;
  parentId?: string | null;
  timestamp?: string;
  message?: {
    role?: string;
    timestamp?: number;
    content?: unknown;
  };
  customType?: string;
  data?: unknown;
  targetId?: string;
  label?: string;
}

type SessionLikeEntry =
  | SessionLikeMessageEntry
  | SessionLikeCustomEntry
  | SessionLikeLabelEntry
  | SessionLikeBranchSummaryEntry
  | SessionLikeGenericEntry;

let cachedSettings: RewindSettings | null = null;

function getSettingsFilePath(): string {
  return join(getAgentDir(), "settings.json");
}

function getDefaultSessionsDir(): string {
  return join(getAgentDir(), "sessions");
}

function getSettings(): RewindSettings {
  if (cachedSettings) {
    return cachedSettings;
  }

  try {
    cachedSettings = JSON.parse(readFileSync(getSettingsFilePath(), "utf-8")) as RewindSettings;
  } catch {
    // Invalid/missing settings must not disable rewind; fall back to defaults.
    cachedSettings = {};
  }

  return cachedSettings;
}

function getSilentCheckpointsSetting(): boolean {
  return getSettings().rewind?.silentCheckpoints === true;
}

function getRetentionSettings(): RewindRetentionSettings | undefined {
  return getSettings().rewind?.retention;
}

function getStartupSweepBudgetMs(): number | undefined {
  const value = getRetentionSettings()?.startupBudgetMs;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return value;
}

function isRewindTurnData(value: unknown): value is RewindTurnData {
  if (!value || typeof value !== "object") return false;
  const data = value as Partial<RewindTurnData>;
  return data.v === 2 && Array.isArray(data.snapshots) && Array.isArray(data.bindings);
}

function isRewindOpData(value: unknown): value is RewindOpData {
  if (!value || typeof value !== "object") return false;
  const data = value as Partial<RewindOpData>;
  return data.v === 2 && Array.isArray(data.snapshots);
}

function isRewindForkPendingData(value: unknown): value is RewindForkPendingData {
  if (!value || typeof value !== "object") return false;
  const data = value as Partial<RewindForkPendingData>;
  return data.v === 2 && typeof data.current === "string" && data.current.length > 0;
}

function canonicalizePath(value: string): string {
  const resolvedValue = resolve(value);
  try {
    return realpathSync.native(resolvedValue);
  } catch {
    // Path may not exist yet; compare with the resolved path directly.
    return resolvedValue;
  }
}

function isInsidePath(targetPath: string, parentPath: string): boolean {
  return isInsideCanonicalPath(canonicalizePath(targetPath), canonicalizePath(parentPath));
}

function isInsideCanonicalPath(targetPath: string, parentPath: string): boolean {
  const rel = relative(parentPath, targetPath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

const SESSION_HEADER_READ_BYTES = 16 * 1024;

async function readSessionHeaderCwd(sessionFile: string): Promise<string | undefined> {
  let text: string;
  try {
    const file = await open(sessionFile, "r");
    try {
      const buffer = Buffer.alloc(SESSION_HEADER_READ_BYTES);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      text = buffer.toString("utf-8", 0, bytesRead);
    } finally {
      await file.close();
    }
  } catch {
    // Skip unreadable session files during best-effort discovery.
    return undefined;
  }

  const newline = text.indexOf("\n");
  try {
    const header = JSON.parse(newline >= 0 ? text.slice(0, newline) : text);
    return header?.type === "session" && typeof header.cwd === "string" ? header.cwd : undefined;
  } catch {
    // Ignore files whose first line is not a session header.
    return undefined;
  }
}

function toTimestamp(value: string | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function getTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: string; text?: string } => !!block && typeof block === "object")
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
}

function updateLabelSet(labelIds: Set<string>, entry: SessionLikeLabelEntry) {
  if (!entry.targetId) return;
  if (entry.label && entry.label.trim()) {
    labelIds.add(entry.targetId);
    return;
  }
  labelIds.delete(entry.targetId);
}

function applyBindings(target: Map<string, string>, snapshots: string[], bindings?: BindingTuple[]) {
  if (!bindings) return;
  for (const [entryId, snapshotIndex] of bindings) {
    const commitSha = snapshots[snapshotIndex];
    if (entryId && commitSha) {
      target.set(entryId, commitSha);
    }
  }
}

function addReferences(target: ParsedLedgerReference[], snapshots: string[], timestamp: number, data: RewindTurnData | RewindOpData) {
  if ("bindings" in data && data.bindings) {
    for (const [entryId, snapshotIndex] of data.bindings) {
      const commitSha = snapshots[snapshotIndex];
      if (!commitSha) continue;
      target.push({ commitSha, entryId, timestamp, kind: "binding" });
    }
  }

  if ("current" in data && typeof data.current === "number") {
    const commitSha = snapshots[data.current];
    if (commitSha) {
      target.push({ commitSha, timestamp, kind: "current" });
    }
  }

  if ("undo" in data && typeof data.undo === "number") {
    const commitSha = snapshots[data.undo];
    if (commitSha) {
      target.push({ commitSha, timestamp, kind: "undo" });
    }
  }
}

function resolveBindingSnapshotIndex(snapshots: string[], commitSha: string): number {
  const existingIndex = snapshots.indexOf(commitSha);
  if (existingIndex >= 0) return existingIndex;
  snapshots.push(commitSha);
  return snapshots.length - 1;
}

function addBindingToCollector(collector: ActivePromptCollector, entryId: string, commitSha: string) {
  const snapshotIndex = resolveBindingSnapshotIndex(collector.snapshots, commitSha);
  collector.bindings.push([entryId, snapshotIndex]);
}

function getCommitFromData(data: RewindOpData, indexKey: "current" | "undo"): string | undefined {
  const snapshotIndex = data[indexKey];
  return typeof snapshotIndex === "number" ? data.snapshots[snapshotIndex] : undefined;
}

function isRestorableTreeEntry(entry: SessionLikeEntry | undefined): boolean {
  if (!entry) return false;
  if (entry.type === "message") {
    return entry.message.role === "user" || entry.message.role === "assistant";
  }
  return entry.type === "branch_summary" || entry.type === "compaction" || entry.type === "custom_message";
}

function isAssistantMessageEntry(entry: SessionLikeEntry): entry is SessionLikeMessageEntry {
  return entry.type === "message" && entry.message.role === "assistant";
}

function findLatestUserMessageEntry(entries: SessionLikeEntry[]): SessionLikeMessageEntry | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.type === "message" && entry.message.role === "user") {
      return entry;
    }
  }
  return null;
}

function findLatestMatchingUserMessageEntry(
  entries: SessionLikeEntry[],
  promptText: string | null | undefined,
): SessionLikeMessageEntry | null {
  if (!promptText) return null;

  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    if (getTextContent(entry.message.content) === promptText) {
      return entry;
    }
  }

  return null;
}

function findAssistantEntryForTurn(entries: SessionLikeEntry[], message: { timestamp?: number; content?: unknown }): SessionLikeMessageEntry | null {
  const targetTimestamp = message.timestamp;
  const targetText = getTextContent(message.content);

  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!isAssistantMessageEntry(entry)) continue;

    if (targetTimestamp !== undefined && entry.message.timestamp === targetTimestamp) {
      return entry;
    }

    if (targetText && getTextContent(entry.message.content) === targetText) {
      return entry;
    }
  }

  return null;
}

export default function rewindExtension(pi: ExtensionAPI) {
  const entryToCommit = new Map<string, string>();
  const parsedSessionCache = new Map<string, { mtimeMs: number; ledger: ParsedSessionLedger }>();

  let repoRoot: string | null = null;
  let sessionId: string | null = null;
  let currentSessionFile: string | undefined;
  let currentParentSession: string | undefined;
  let currentSessionCwd: string | undefined;
  let isGitRepo = false;
  let lastExact: ExactState | null = null;
  let activeBranchState: ActiveBranchState = {};
  let promptCollector: ActivePromptCollector | null = null;
  let pendingTreeState: PendingResultingState | null = null;
  let activePromptText: string | null = null;
  let newSnapshotsSinceSweep = 0;
  let retentionSweep: Promise<void> | undefined;
  let sweepCompletedThisSession = false;
  let forceConversationOnlyOnNextFork = false;
  let forceConversationOnlySource: string | null = null;
  let snapshotIndex: SnapshotIndex | null = null;
  const changeTimeProbes = new Map<string, string>();
  let captureQueue: Promise<unknown> = Promise.resolve();

  function notify(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info") {
    if (!ctx.hasUI) return;
    if (level === "info" && getSilentCheckpointsSetting()) return;
    ctx.ui.notify(message, level);
  }

  function updateStatus(ctx: ExtensionContext) {
    if (!ctx.hasUI) return;
    if (!isGitRepo || getSilentCheckpointsSetting()) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }

    const uniqueSnapshots = new Set(entryToCommit.values()).size;
    const label = `${entryToCommit.size} points / ${uniqueSnapshots} snapshots`;
    // Hosts that spread a UI context whose `theme` is a prototype getter hand us no theme (#24).
    const theme = ctx.ui.theme as typeof ctx.ui.theme | undefined;
    ctx.ui.setStatus(STATUS_KEY, theme ? theme.fg("dim", "◆ ") + theme.fg("muted", label) : `◆ ${label}`);
  }

  function resetState() {
    entryToCommit.clear();
    parsedSessionCache.clear();
    repoRoot = null;
    sessionId = null;
    currentSessionFile = undefined;
    currentParentSession = undefined;
    currentSessionCwd = undefined;
    isGitRepo = false;
    lastExact = null;
    activeBranchState = {};
    promptCollector = null;
    pendingTreeState = null;
    activePromptText = null;
    newSnapshotsSinceSweep = 0;
    sweepCompletedThisSession = false;
    forceConversationOnlyOnNextFork = false;
    forceConversationOnlySource = null;
    cachedSettings = null;
  }

  function syncSessionIdentity(ctx: ExtensionContext) {
    sessionId = ctx.sessionManager.getSessionId();
    currentSessionFile = ctx.sessionManager.getSessionFile();
    currentParentSession = ctx.sessionManager.getHeader()?.parentSession;
    currentSessionCwd = ctx.sessionManager.getCwd();
  }

  async function execGitChecked(args: string[]): Promise<GitExecResult> {
    const result = await pi.exec("git", args);
    if (result.code !== 0) {
      const stderr = result.stderr.trim();
      throw new Error(stderr || `git ${args.join(" ")} failed with code ${result.code}`);
    }
    return result;
  }

  async function getRepoRoot(exec: ExecFn): Promise<string> {
    if (repoRoot) return repoRoot;
    const result = await exec("git", ["rev-parse", "--show-toplevel"]);
    if (result.code !== 0) {
      const stderr = result.stderr.trim();
      throw new Error(stderr || `git rev-parse --show-toplevel failed with code ${result.code}`);
    }
    repoRoot = result.stdout.trim();
    return repoRoot;
  }

  async function getGitlinkEntries(treeSha: string, gitPrefix: string[] = []): Promise<GitlinkEntry[]> {
    const result = await execGitChecked([...gitPrefix, "ls-tree", "-r", "-z", treeSha, "--"]);
    return parseGitlinkEntries(result.stdout);
  }

  function parseGitlinkEntries(output: string): GitlinkEntry[] {
    return output.split("\0").flatMap((record) => {
      const separator = record.indexOf("\t");
      if (separator < 0) return [];

      const [mode, type, commitSha] = record.slice(0, separator).split(/\s+/);
      if (mode !== "160000" || type !== "commit" || !commitSha) return [];
      return [{ path: record.slice(separator + 1), commitSha }];
    });
  }

  async function getIndexedGitlinkEntries(): Promise<GitlinkEntry[]> {
    const result = await execGitChecked(["ls-files", "--stage", "-z"]);
    return parseGitlinkEntries(result.stdout);
  }

  async function assertSubmoduleWorktreesClean(root: string, entries: GitlinkEntry[], action: string) {
    for (const entry of entries) {
      const submodulePath = resolve(root, entry.path);
      if (!isInsidePath(submodulePath, root)) {
        throw new UnsupportedSubmoduleStateError(`refusing ${action} for submodule path outside repo root: ${entry.path}`);
      }

      const status = await pi.exec("git", ["-C", submodulePath, "status", "--porcelain", "--untracked-files=all"]);
      if (status.code !== 0) {
        throw new UnsupportedSubmoduleStateError(`cannot ${action} with uninitialized submodule: ${entry.path}`);
      }
      if (status.stdout.trim()) {
        throw new UnsupportedSubmoduleStateError(`cannot ${action} with dirty submodule: ${entry.path}`);
      }
    }
  }

  async function prepareSubmoduleRestore(root: string, currentEntries: GitlinkEntry[], targetEntries: GitlinkEntry[]) {
    const currentPaths = new Set(currentEntries.map((entry) => entry.path));
    const targetPaths = new Set(targetEntries.map((entry) => entry.path));
    const changedPaths = [...new Set([...currentPaths, ...targetPaths])]
      .filter((entryPath) => !currentPaths.has(entryPath) || !targetPaths.has(entryPath));
    if (changedPaths.length > 0) {
      throw new UnsupportedSubmoduleStateError(
        `exact rewind does not support adding or removing submodules: ${changedPaths.join(", ")}`,
      );
    }

    // A submodule whose gitlink commit is the same in both trees needs no checkout, so skip its nested check.
    const currentCommits = new Map(currentEntries.map((entry) => [entry.path, entry.commitSha]));
    const changedTargets = targetEntries.filter((entry) => currentCommits.get(entry.path) !== entry.commitSha);
    const changedCommitPaths = new Set(changedTargets.map((entry) => entry.path));

    await assertSubmoduleWorktreesClean(root, currentEntries, "restore exact files");

    const commitsToInspect = new Map<string, GitlinkEntry>();
    for (const entry of [...currentEntries, ...targetEntries]) {
      commitsToInspect.set(`${entry.path}\0${entry.commitSha}`, entry);
    }

    for (const entry of commitsToInspect.values()) {
      const entryPath = entry.path;
      const commitSha = entry.commitSha;
      const submodulePath = resolve(root, entryPath);
      const commit = await pi.exec("git", ["-C", submodulePath, "cat-file", "-e", `${commitSha}^{commit}`]);
      if (commit.code !== 0) {
        throw new UnsupportedSubmoduleStateError(
          `cannot inspect submodule ${entryPath}: commit ${commitSha.slice(0, 12)} is unavailable locally`,
        );
      }
      if (!changedCommitPaths.has(entryPath)) continue;

      const targetTreeSha = (await execGitChecked(["-C", submodulePath, "show", "-s", "--format=%T", commitSha])).stdout.trim();
      const nestedEntries = await getGitlinkEntries(targetTreeSha, ["-C", submodulePath]);
      if (nestedEntries.length > 0) {
        throw new UnsupportedSubmoduleStateError(`cannot restore nested submodules: ${entryPath}`);
      }
    }
    return changedTargets;
  }

  async function restoreSubmodules(root: string, entries: GitlinkEntry[]) {
    for (const entry of entries) {
      await execGitChecked(["-C", resolve(root, entry.path), "checkout", "--detach", entry.commitSha]);
    }
  }

  function enqueueCapture<T>(task: () => Promise<T>): Promise<T> {
    // Captures share one index file; git fails on index.lock if two overlap.
    const run = captureQueue.then(task);
    captureQueue = run.catch(() => undefined);
    return run;
  }

  async function disposeSnapshotIndex() {
    const current = snapshotIndex;
    snapshotIndex = null;
    if (!current) return;
    await rm(current.dir, { recursive: true, force: true }).catch(() => {
      // Best effort cleanup for snapshot index directory.
    });
  }

  function releaseSnapshotIndex(): Promise<void> {
    return enqueueCapture(disposeSnapshotIndex);
  }

  async function getSnapshotIndexEnv(root: string): Promise<NodeJS.ProcessEnv> {
    if (snapshotIndex?.root !== root) {
      await disposeSnapshotIndex();
      snapshotIndex = { root, dir: await mkdtemp(join(tmpdir(), "pi-rewind-")) };
    }
    return { ...process.env, GIT_INDEX_FILE: join(snapshotIndex.dir, "index") };
  }

  async function inspectSnapshotIndex(root: string, env: NodeJS.ProcessEnv): Promise<SnapshotIndexListing> {
    // latin1 round-trips path bytes exactly; --debug adds each entry's stat data after it.
    const { stdout } = await execAsync(`${SNAPSHOT_GIT} ls-files --stage --debug -z`, {
      cwd: root,
      env,
      encoding: "latin1",
      maxBuffer: LIST_MAX_BUFFER,
    });
    const entries: SnapshotIndexListing["entries"] = [];
    const attributeEntries: string[] = [];
    const entryPattern = /([^\0]*)\0 {2}ctime: (\d+):\d+\n {2}mtime: (\d+):\d+\n.*\n.*\n {2}size: (\d+)\t.*\n/y;
    while (entryPattern.lastIndex < stdout.length) {
      const match = entryPattern.exec(stdout);
      if (!match) throw new Error("Unexpected git ls-files --debug output");
      const [, record, ctimeSec, mtimeSec, size] = match;
      const path = Buffer.from(record.slice(record.indexOf("\t") + 1), "latin1").toString("utf8");
      entries.push({ record, path, ctimeSec: Number(ctimeSec), mtimeSec: Number(mtimeSec), size: Number(size) });
      if (path === ".gitattributes" || path.endsWith("/.gitattributes")) attributeEntries.push(record);
    }

    // Attributes and conversion config also decide what git add stores.
    const config = await pi.exec("git", ["config", "-z", "--get-regexp", SNAPSHOT_CONFIG_PATTERN]);
    // Exit code 1 only means that no key matched.
    if (config.code > 1) throw new Error(config.stderr.trim() || `git config failed with code ${config.code}`);
    const externalAttributes: string[] = [];
    for (const file of await getExternalAttributeFiles(root)) {
      externalAttributes.push(file, await readFile(file, "utf8").catch(() => ""));
    }
    return { entries, conversionInputs: [...attributeEntries, config.stdout, ...externalAttributes].join("\0") };
  }

  async function getExternalAttributeFiles(root: string): Promise<string[]> {
    // Their paths change only with fingerprinted config, so look them up once.
    if (snapshotIndex?.externalAttributeFiles) return snapshotIndex.externalAttributeFiles;

    const infoAttributes = (await execGitChecked(["-C", root, "rev-parse", "--git-path", "info/attributes"])).stdout.trim();
    const files = [resolve(root, infoAttributes)];
    const globalAttributes = await pi.exec("git", ["config", "--path", "core.attributesFile"]);
    if (globalAttributes.code === 0) {
      files.push(resolve(root, globalAttributes.stdout.trim()));
    } else {
      const configHome = process.env.XDG_CONFIG_HOME || join(process.env.HOME || homedir(), ".config");
      files.push(join(configHome, "git", "attributes"));
    }
    // Only git 2.42+ can report the system-wide file.
    const systemAttributes = await pi.exec("git", ["var", "GIT_ATTR_SYSTEM"]);
    if (systemAttributes.code === 0 && systemAttributes.stdout.trim()) files.push(systemAttributes.stdout.trim());

    if (snapshotIndex) snapshotIndex.externalAttributeFiles = files;
    return files;
  }

  async function reusedIndexIsStale(root: string, env: NodeJS.ProcessEnv, listing: SnapshotIndexListing): Promise<boolean> {
    // git reapplies eol and filter conversion only to files it rehashes.
    if (listing.conversionInputs !== snapshotIndex?.conversionInputs) return true;

    // Files that became ignored stay tracked in a reused index.
    const { stdout: ignored } = await execAsync(`${SNAPSHOT_GIT} ls-files -z --cached --ignored --exclude-standard`, {
      cwd: root,
      env,
      maxBuffer: LIST_MAX_BUFFER,
    });
    if (ignored) return true;

    // On case-insensitive filesystems, a case-only rename keeps the old name.
    return hasCaseOnlyRenames(root, listing.entries);
  }

  async function hasCaseOnlyRenames(root: string, indexedEntries: SnapshotIndexListing["entries"]): Promise<boolean> {
    if (snapshotIndex && snapshotIndex.ignoreCase === undefined) {
      const result = await pi.exec("git", ["config", "--bool", "core.ignorecase"]);
      snapshotIndex.ignoreCase = result.stdout.trim() === "true";
    }
    if (!snapshotIndex?.ignoreCase) return false;

    const indexedNamesByDir = new Map<string, Set<string>>();
    for (const { path } of indexedEntries) {
      let dir = "";
      for (const name of path.split("/")) {
        const names = indexedNamesByDir.get(dir) ?? new Set<string>();
        names.add(name);
        indexedNamesByDir.set(dir, names);
        dir = dir ? `${dir}/${name}` : name;
      }
    }

    for (const [dir, names] of indexedNamesByDir) {
      const namesOnDisk = new Set(await readdir(join(root, dir)).catch(() => [] as string[]));
      for (const name of names) {
        if (!namesOnDisk.has(name)) return true;
      }
    }
    return false;
  }

  async function forgetRacyStatData(root: string, env: NodeJS.ProcessEnv, listing: SnapshotIndexListing, startedSec: number) {
    // git compares whole-second ctimes, so a same-size write in the second a file was
    // hashed, with its mtime restored, looks unchanged. Any later write lands in a later second.
    await forgetStatData(root, env, listing.entries.filter((entry) => entry.ctimeSec >= startedSec));
  }

  async function forgetStatData(root: string, env: NodeJS.ProcessEnv, entries: SnapshotIndexListing["entries"]) {
    if (entries.length === 0) return;
    // Re-staging an entry without stat data makes the next git add rehash it.
    const update = execAsync(`${SNAPSHOT_GIT} update-index -z --index-info`, { cwd: root, env });
    update.child.stdin?.end(entries.map((entry) => `${entry.record}\0`).join(""), "latin1");
    await update;
  }

  async function readVolumeChangeTime(root: string): Promise<bigint | undefined> {
    let probe = changeTimeProbes.get(root);
    if (!probe) {
      const gitDir = (await execGitChecked(["-C", root, "rev-parse", "--git-dir"])).stdout.trim();
      probe = join(resolve(root, gitDir), `pi-rewind-change-time-${process.pid}`);
      changeTimeProbes.set(root, probe);
    }
    try {
      // A file changed now carries the volume clock's current time as its change time.
      await writeFile(probe, "");
      await utimes(probe, 0, 0);
      const [probeStats, rootStats] = await Promise.all([lstat(probe, { bigint: true }), lstat(root, { bigint: true })]);
      // Volumes without change times (FAT, exFAT) report the mtime or nothing instead, and
      // a git dir on another volume says nothing about the worktree's.
      if (probeStats.dev !== rootStats.dev || probeStats.ctimeNs <= probeStats.mtimeNs) return undefined;
      return probeStats.ctimeNs;
    } catch {
      // A read-only git dir falls back to a fresh index.
      return undefined;
    } finally {
      await rm(probe, { force: true }).catch(() => {
        // Best effort cleanup for the probe file.
      });
    }
  }

  async function forgetFilesChangedSinceLastCapture(root: string, env: NodeJS.ProcessEnv): Promise<Map<string, bigint> | undefined> {
    const { changeTime, entries, changeTimes } = snapshotIndex ?? {};
    // The last capture read no change times to compare with.
    if (changeTime === undefined || !entries) return undefined;
    const since = changeTime - CHANGE_TIME_MARGIN_NS;
    // Node reports the NTFS change time as ctime.
    const stats = await Promise.all(entries.map((entry) => lstat(join(root, entry.path), { bigint: true }).catch(() => undefined)));
    const seen = new Map<string, bigint>();
    const missed = entries.filter((entry, index) => {
      const current = stats[index];
      // git add -A drops deleted files.
      if (!current) return false;
      seen.set(entry.path, current.ctimeNs);
      // git already rehashes a file whose size or whole-second mtime changed; the index keeps
      // only the low 32 bits of the size.
      if (BigInt.asUintN(32, current.size) !== BigInt(entry.size) || current.mtimeMs / 1000n !== BigInt(entry.mtimeSec)) return false;
      // A window alone misses writes after the clock is set back, so also compare with the
      // change time seen last time, which alone misses same-tick writes. Without one, rehash.
      const previous = changeTimes?.get(entry.path);
      return previous === undefined || current.ctimeNs >= since || current.ctimeNs !== previous;
    });
    await forgetStatData(root, env, missed);
    return seen;
  }

  function captureWorktreeTree(): Promise<{ treeSha: string }> {
    return enqueueCapture(captureWorktreeTreeNow);
  }

  async function captureWorktreeTreeNow(): Promise<{ treeSha: string }> {
    const root = await getRepoRoot(pi.exec);

    try {
      // Windows reports creation time as ctime, so its stat check can miss a rewrite that
      // NTFS change times still show; without them, keep a fresh index per checkpoint.
      const changeTime = process.platform === "win32" ? await readVolumeChangeTime(root) : undefined;
      if (process.platform === "win32" && changeTime === undefined) await disposeSnapshotIndex();
      // Reusing the index lets git rehash only files whose stat data changed.
      let reused = snapshotIndex?.root === root;
      const startedSec = Math.floor(Date.now() / 1000);
      let env = await getSnapshotIndexEnv(root);
      let changeTimes: Map<string, bigint> | undefined;
      if (reused && changeTime !== undefined) {
        changeTimes = await forgetFilesChangedSinceLastCapture(root, env);
        if (!changeTimes) {
          await disposeSnapshotIndex();
          reused = false;
          env = await getSnapshotIndexEnv(root);
        }
      }
      // Git for Windows' default autocrlf=true would restore LF files as CRLF.
      await execAsync(`${SNAPSHOT_GIT} -c core.autocrlf=false add -A`, { cwd: root, env });
      let listing = await inspectSnapshotIndex(root, env);
      // Start over whenever reuse could differ from a fresh index.
      if (reused && (await reusedIndexIsStale(root, env, listing))) {
        await disposeSnapshotIndex();
        env = await getSnapshotIndexEnv(root);
        await execAsync(`${SNAPSHOT_GIT} -c core.autocrlf=false add -A`, { cwd: root, env });
        listing = await inspectSnapshotIndex(root, env);
      }
      snapshotIndex!.conversionInputs = listing.conversionInputs;
      snapshotIndex!.changeTime = changeTime;
      snapshotIndex!.entries = changeTime === undefined ? undefined : listing.entries;
      snapshotIndex!.changeTimes = changeTimes;

      const { stdout } = await execAsync(`${SNAPSHOT_GIT} write-tree`, { cwd: root, env });
      const treeSha = stdout.trim();
      await forgetRacyStatData(root, env, listing, startedSec);
      const entriesByPath = new Map<string, GitlinkEntry>();
      for (const entry of await getIndexedGitlinkEntries()) entriesByPath.set(entry.path, entry);
      for (const entry of await getGitlinkEntries(treeSha)) entriesByPath.set(entry.path, entry);
      await assertSubmoduleWorktreesClean(root, [...entriesByPath.values()], "capture exact files");
      return { treeSha };
    } catch (error) {
      // A failed capture must not seed the next one.
      await disposeSnapshotIndex();
      throw error;
    }
  }

  async function getCommitTreeSha(commitSha: string): Promise<string> {
    const result = await execGitChecked(["show", "-s", "--format=%T", commitSha]);
    return result.stdout.trim();
  }

  async function commitExists(commitSha: string): Promise<boolean> {
    const result = await pi.exec("git", ["cat-file", "-e", `${commitSha}^{commit}`]);
    return result.code === 0;
  }

  async function getExistingCommits(commitShas: string[]): Promise<Set<string>> {
    // Only full object names: a ledger value with a space or newline would make the batch output ambiguous.
    const names = commitShas.filter((commitSha) => /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commitSha));
    if (names.length === 0) return new Set();
    // One process for the whole batch; pi.exec has no stdin.
    const check = execAsync("git cat-file --batch-check", { cwd: await getRepoRoot(pi.exec), maxBuffer: LIST_MAX_BUFFER });
    check.child.stdin?.end(names.map((name) => `${name}\n`).join(""));
    const { stdout } = await check;
    // Lines are "<sha> <type> <size>", or "<sha> missing".
    return new Set(stdout.split("\n").map((line) => line.split(" ")).filter(([, type]) => type === "commit").map(([commitSha]) => commitSha));
  }

  async function getStoreHead(): Promise<string | undefined> {
    const result = await pi.exec("git", ["rev-parse", "--verify", STORE_REF]);
    if (result.code !== 0) {
      return undefined;
    }
    const value = result.stdout.trim();
    return value || undefined;
  }

  async function createStoreKeepaliveCommit(snapshotCommitSha: string, previousStoreHead?: string): Promise<string> {
    const args = ["commit-tree", EMPTY_TREE_SHA];

    if (previousStoreHead) {
      args.push("-p", previousStoreHead);
    }

    args.push("-p", snapshotCommitSha, "-m", "pi rewind store");
    const result = await execGitChecked(args);
    return result.stdout.trim();
  }

  async function appendSnapshotToStore(commitSha: string): Promise<void> {
    let attempts = 0;
    let lastError: unknown;

    while (attempts < 5) {
      attempts += 1;
      const oldHead = await getStoreHead();
      const keepaliveCommit = await createStoreKeepaliveCommit(commitSha, oldHead);

      try {
        if (oldHead) {
          await execGitChecked(["update-ref", STORE_REF, keepaliveCommit, oldHead]);
        } else {
          await execGitChecked(["update-ref", STORE_REF, keepaliveCommit, LEGACY_ZERO_SHA]);
        }
        return;
      } catch (error) {
        // Retry if another process updated the store ref concurrently.
        // Keep the most recent error for actionable failure context.
        lastError = error;
      }
    }

    const detail = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(`failed to update rewind store ref: ${detail}`);
  }

  async function rewriteStore(liveCommitShas: string[], expiredCommitShas: Set<string>): Promise<void> {
    let attempts = 0;
    let lastError: unknown;

    while (attempts < 5) {
      attempts += 1;
      const oldHead = await getStoreHead();
      // Other sessions share the store, so only drop snapshots this sweep read and expired.
      // Members are re-read from the head the compare-and-swap uses, which keeps concurrent appends.
      // Snapshots are root commits; keepalive commits always have parents.
      const members = oldHead
        ? (await execGitChecked(["rev-list", "--max-parents=0", oldHead])).stdout.split("\n").filter(Boolean)
        : [];
      const memberSet = new Set(members);
      const kept = members.filter((commitSha) => !expiredCommitShas.has(commitSha));
      const added = liveCommitShas.filter((commitSha) => !memberSet.has(commitSha));
      if (kept.length === members.length && added.length === 0) {
        return;
      }

      let head: string | undefined;
      for (const commitSha of [...kept, ...added]) {
        head = await createStoreKeepaliveCommit(commitSha, head);
      }

      try {
        if (head) {
          await execGitChecked(["update-ref", STORE_REF, head, oldHead ?? LEGACY_ZERO_SHA]);
        } else {
          // Every member expired, so nothing is left to keep alive.
          await execGitChecked(["update-ref", "-d", STORE_REF, oldHead!]);
        }
        return;
      } catch (error) {
        // Retry if another process updated the store ref concurrently.
        // Keep the most recent error for actionable failure context.
        lastError = error;
      }
    }

    const detail = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(`failed to rewrite rewind store ref: ${detail}`);
  }

  async function ensureSnapshotForTree(treeSha: string): Promise<string> {
    if (lastExact && lastExact.treeSha === treeSha) {
      return lastExact.commitSha;
    }

    const result = await execGitChecked(["commit-tree", treeSha, "-m", "pi rewind snapshot"]);
    const commitSha = result.stdout.trim();
    await appendSnapshotToStore(commitSha);
    lastExact = { commitSha, treeSha };
    newSnapshotsSinceSweep += 1;
    return commitSha;
  }

  async function ensureSnapshotForCurrentWorktree(): Promise<string> {
    const { treeSha } = await captureWorktreeTree();
    return ensureSnapshotForTree(treeSha);
  }

  async function deletePathsFromWorkingTree(paths: string[]) {
    if (paths.length === 0) return;
    const root = await getRepoRoot(pi.exec);

    for (const repoRelativePath of paths) {
      const absolutePath = resolve(root, repoRelativePath);
      if (!isInsidePath(absolutePath, root)) {
        throw new Error(`refusing to delete path outside repo root: ${repoRelativePath}`);
      }
      await rm(absolutePath, { recursive: true, force: true });
    }
  }

  async function getDeletedPaths(currentTreeSha: string, targetTreeSha: string): Promise<string[]> {
    const result = await execGitChecked([
      "diff",
      "--name-only",
      "--diff-filter=D",
      "-z",
      currentTreeSha,
      targetTreeSha,
      "--",
    ]);

    return result.stdout.split("\0").filter(Boolean);
  }

  async function restoreCommitExactly(targetCommitSha: string): Promise<{ changed: boolean; undoCommitSha?: string; targetTreeSha: string }> {
    const { treeSha: currentTreeSha } = await captureWorktreeTree();
    const targetTreeSha = await getCommitTreeSha(targetCommitSha);

    const currentSubmodules = await getGitlinkEntries(currentTreeSha);
    const targetSubmodules = await getGitlinkEntries(targetTreeSha);
    const changedSubmodules = currentSubmodules.length > 0 || targetSubmodules.length > 0
      ? await prepareSubmoduleRestore(repoRoot!, currentSubmodules, targetSubmodules)
      : [];

    if (currentTreeSha === targetTreeSha) {
      lastExact = { commitSha: targetCommitSha, treeSha: targetTreeSha };
      return { changed: false, targetTreeSha };
    }

    const undoCommitSha = await ensureSnapshotForTree(currentTreeSha);
    const pathsToDelete = await getDeletedPaths(currentTreeSha, targetTreeSha);
    await deletePathsFromWorkingTree(pathsToDelete);
    await execGitChecked(["-c", "core.autocrlf=false", "restore", `--source=${targetCommitSha}`, "--worktree", "--", "."]);
    if (targetSubmodules.length > 0) {
      await restoreSubmodules(repoRoot!, changedSubmodules);
      const { treeSha: restoredTreeSha } = await captureWorktreeTree();
      if (restoredTreeSha !== targetTreeSha) {
        throw new Error(`submodule restore did not produce target tree ${targetTreeSha}`);
      }
    }
    lastExact = { commitSha: targetCommitSha, treeSha: targetTreeSha };
    return { changed: true, undoCommitSha, targetTreeSha };
  }

  function bindPendingPromptUser(entries: SessionLikeEntry[], collector: ActivePromptCollector) {
    if (!collector.pendingUserCommitSha) return;

    const runEntries = entries.slice(collector.startBranchLength);
    const userEntry = findLatestMatchingUserMessageEntry(runEntries, collector.promptText) ?? findLatestUserMessageEntry(runEntries);
    if (!userEntry) return;
    if (collector.bindings.some(([entryId]) => entryId === userEntry.id)) {
      collector.pendingUserCommitSha = undefined;
      return;
    }

    addBindingToCollector(collector, userEntry.id, collector.pendingUserCommitSha);
    collector.pendingUserCommitSha = undefined;
  }

  function appendRewindTurn(ctx: ExtensionContext, collector: ActivePromptCollector) {
    if (collector.bindings.length === 0) return;

    const data: RewindTurnData = {
      v: RETENTION_VERSION,
      snapshots: collector.snapshots,
      bindings: collector.bindings,
    };

    pi.appendEntry("rewind-turn", data);
    applyBindings(entryToCommit, data.snapshots, data.bindings);

    const latestBinding = data.bindings[data.bindings.length - 1];
    if (latestBinding) {
      activeBranchState.currentCommitSha = data.snapshots[latestBinding[1]];
      activeBranchState.currentTreeSha = lastExact?.commitSha === activeBranchState.currentCommitSha ? lastExact.treeSha : undefined;
    }

    updateStatus(ctx);
  }

  function appendRewindOp(ctx: ExtensionContext, data: RewindOpData) {
    const hasBindings = Boolean(data.bindings?.length);
    const hasCurrent = typeof data.current === "number";
    const hasUndo = typeof data.undo === "number";
    if (!hasBindings && !hasCurrent && !hasUndo) return;

    pi.appendEntry("rewind-op", data);
    applyBindings(entryToCommit, data.snapshots, data.bindings);

    const currentCommitSha = getCommitFromData(data, "current");
    if (currentCommitSha) {
      activeBranchState.currentCommitSha = currentCommitSha;
      activeBranchState.currentTreeSha = lastExact?.commitSha === currentCommitSha ? lastExact.treeSha : undefined;
    }

    const undoCommitSha = getCommitFromData(data, "undo");
    if (undoCommitSha) {
      activeBranchState.undoCommitSha = undoCommitSha;
    }

    updateStatus(ctx);
  }

  function appendForkPendingState(data: PendingResultingState) {
    const forkPending: RewindForkPendingData = {
      v: RETENTION_VERSION,
      current: data.currentCommitSha,
    };

    if (data.undoCommitSha) {
      forkPending.undo = data.undoCommitSha;
    }

    pi.appendEntry("rewind-fork-pending", forkPending);
  }

  function buildCurrentSessionLedger(ctx: ExtensionContext): ParsedSessionLedger {
    const ledger: ParsedSessionLedger = {
      sessionFile: currentSessionFile ?? "",
      sessionId: ctx.sessionManager.getSessionId(),
      cwd: ctx.sessionManager.getCwd(),
      parentSession: ctx.sessionManager.getHeader()?.parentSession,
      entryToCommit: new Map<string, string>(),
      labeledEntryIds: new Set<string>(),
      references: [],
    };

    for (const rawEntry of ctx.sessionManager.getEntries() as SessionLikeEntry[]) {
      if (rawEntry.type === "custom" && rawEntry.customType === "rewind-turn" && isRewindTurnData(rawEntry.data)) {
        applyBindings(ledger.entryToCommit, rawEntry.data.snapshots, rawEntry.data.bindings);
        addReferences(ledger.references, rawEntry.data.snapshots, toTimestamp(rawEntry.timestamp), rawEntry.data);
        continue;
      }

      if (rawEntry.type === "custom" && rawEntry.customType === "rewind-op" && isRewindOpData(rawEntry.data)) {
        applyBindings(ledger.entryToCommit, rawEntry.data.snapshots, rawEntry.data.bindings);
        addReferences(ledger.references, rawEntry.data.snapshots, toTimestamp(rawEntry.timestamp), rawEntry.data);
        const currentCommitSha = getCommitFromData(rawEntry.data, "current");
        if (currentCommitSha) ledger.latestCurrentCommitSha = currentCommitSha;
        const undoCommitSha = getCommitFromData(rawEntry.data, "undo");
        if (undoCommitSha) ledger.latestUndoCommitSha = undoCommitSha;
        continue;
      }

      if (rawEntry.type === "custom" && rawEntry.customType === "rewind-fork-pending" && isRewindForkPendingData(rawEntry.data)) {
        ledger.latestForkPending = rawEntry.data;
        continue;
      }

      if (rawEntry.type === "label") {
        updateLabelSet(ledger.labeledEntryIds, rawEntry);
      }
    }

    return ledger;
  }

  async function parseSessionLedgerFile(sessionFile: string): Promise<ParsedSessionLedger | null> {
    try {
      const fileStat = await stat(sessionFile);
      const cached = parsedSessionCache.get(sessionFile);
      if (cached && cached.mtimeMs === fileStat.mtimeMs) {
        return cached.ledger;
      }

      const content = await readFile(sessionFile, "utf-8");
      const ledger: ParsedSessionLedger = {
        sessionFile,
        entryToCommit: new Map<string, string>(),
        labeledEntryIds: new Set<string>(),
        references: [],
      };

      const hasRewindEntries = content.includes('"rewind-');

      if (!hasRewindEntries) {
        // Fast path: extract session header only, skip line-by-line JSON parsing
        let pos = 0;
        for (let i = 0; i < 5 && pos < content.length; i++) {
          const nextNewline = content.indexOf("\n", pos);
          const line = nextNewline >= 0 ? content.substring(pos, nextNewline) : content.substring(pos);
          pos = nextNewline >= 0 ? nextNewline + 1 : content.length;
          if (!line) continue;
          try {
            const entry = JSON.parse(line);
            if (entry?.type === "session") {
              ledger.sessionId = entry.id;
              ledger.cwd = entry.cwd;
              ledger.parentSession = entry.parentSession;
              break;
            }
          } catch {
            // Ignore malformed header lines from partial/corrupt session files.
            continue;
          }
        }
        parsedSessionCache.set(sessionFile, { mtimeMs: fileStat.mtimeMs, ledger });
        return ledger;
      }

      const lines = content.split("\n").filter(Boolean);

      for (const line of lines) {
        let entry: SessionLikeGenericEntry | null = null;
        try {
          const parsed = JSON.parse(line);
          if (parsed && typeof parsed === "object") {
            entry = parsed as SessionLikeGenericEntry;
          }
        } catch {
          // Ignore malformed JSONL lines; retention discovery is best-effort.
          continue;
        }

        if (!entry) continue;

        if (entry?.type === "session") {
          ledger.sessionId = entry.id;
          ledger.cwd = entry.cwd;
          ledger.parentSession = entry.parentSession;
          continue;
        }

        if (entry?.type === "custom" && entry?.customType === "rewind-turn" && isRewindTurnData(entry.data)) {
          applyBindings(ledger.entryToCommit, entry.data.snapshots, entry.data.bindings);
          addReferences(ledger.references, entry.data.snapshots, toTimestamp(entry.timestamp), entry.data);
          continue;
        }

        if (entry?.type === "custom" && entry?.customType === "rewind-op" && isRewindOpData(entry.data)) {
          applyBindings(ledger.entryToCommit, entry.data.snapshots, entry.data.bindings);
          addReferences(ledger.references, entry.data.snapshots, toTimestamp(entry.timestamp), entry.data);
          const currentCommitSha = getCommitFromData(entry.data, "current");
          if (currentCommitSha) ledger.latestCurrentCommitSha = currentCommitSha;
          const undoCommitSha = getCommitFromData(entry.data, "undo");
          if (undoCommitSha) ledger.latestUndoCommitSha = undoCommitSha;
          continue;
        }

        if (entry?.type === "custom" && entry?.customType === "rewind-fork-pending" && isRewindForkPendingData(entry.data)) {
          ledger.latestForkPending = entry.data;
          continue;
        }

        if (entry?.type === "label") {
          updateLabelSet(ledger.labeledEntryIds, entry);
        }
      }

      parsedSessionCache.set(sessionFile, { mtimeMs: fileStat.mtimeMs, ledger });
      return ledger;
    } catch {
      // Unreadable/missing session file: skip it and continue lineage/discovery.
      return null;
    }
  }

  async function resolveEntrySnapshotWithLineage(entryId: string, sessionFile = currentSessionFile): Promise<string | undefined> {
    let cursor = sessionFile;

    while (cursor) {
      const ledger = cursor === currentSessionFile ? buildCurrentSessionLedgerFromMemory() : await parseSessionLedgerFile(cursor);
      if (!ledger) break;

      const commitSha = ledger.entryToCommit.get(entryId);
      if (commitSha && (await commitExists(commitSha))) {
        return commitSha;
      }

      cursor = ledger.parentSession;
    }

    return undefined;
  }

  function buildCurrentSessionLedgerFromMemory(): ParsedSessionLedger {
    return {
      sessionFile: currentSessionFile ?? "",
      sessionId: sessionId ?? undefined,
      cwd: currentSessionCwd,
      parentSession: currentParentSession,
      entryToCommit: new Map(entryToCommit),
      labeledEntryIds: new Set(),
      references: [],
      latestCurrentCommitSha: activeBranchState.currentCommitSha,
      latestUndoCommitSha: activeBranchState.undoCommitSha,
    };
  }

  async function reconstructState(ctx: ExtensionContext) {
    entryToCommit.clear();
    activeBranchState = {};
    lastExact = null;

    const currentLedger = buildCurrentSessionLedger(ctx);
    for (const [entryId, commitSha] of currentLedger.entryToCommit.entries()) {
      entryToCommit.set(entryId, commitSha);
    }

    let latestVisibleBindingCommitSha: string | undefined;
    for (const entry of ctx.sessionManager.getBranch() as SessionLikeEntry[]) {
      const boundCommitSha = entry.id ? entryToCommit.get(entry.id) : undefined;
      if (boundCommitSha && isRestorableTreeEntry(entry)) {
        latestVisibleBindingCommitSha = boundCommitSha;
      }

      if (entry.type === "custom" && entry.customType === "rewind-op" && isRewindOpData(entry.data)) {
        const currentCommitSha = getCommitFromData(entry.data, "current");
        if (currentCommitSha) {
          activeBranchState.currentCommitSha = currentCommitSha;
        }
        const undoCommitSha = getCommitFromData(entry.data, "undo");
        if (undoCommitSha) {
          activeBranchState.undoCommitSha = undoCommitSha;
        }
      }
    }

    if (!activeBranchState.currentCommitSha) {
      activeBranchState.currentCommitSha = latestVisibleBindingCommitSha;
    }

    if (activeBranchState.currentCommitSha && (await commitExists(activeBranchState.currentCommitSha))) {
      activeBranchState.currentTreeSha = await getCommitTreeSha(activeBranchState.currentCommitSha);
      const { treeSha: worktreeTreeSha } = await captureWorktreeTree();

      if (activeBranchState.currentTreeSha === worktreeTreeSha) {
        lastExact = {
          commitSha: activeBranchState.currentCommitSha,
          treeSha: activeBranchState.currentTreeSha,
        };
      }
    }
  }

  // Every worktree of a repository shares refs/pi-rewind/store, so a sweep reads the sessions of all of them.
  async function discoverSessionFiles(isInsideRepo: (cwd: string) => boolean): Promise<string[]> {
    const discovered = new Set<string>();

    const roots = new Set<string>();
    const defaultSessionsDir = getDefaultSessionsDir();
    if (existsSync(defaultSessionsDir)) {
      roots.add(defaultSessionsDir);
    }
    if (currentSessionFile) {
      roots.add(dirname(currentSessionFile));
    }

    const stack = [...roots];
    while (stack.length > 0) {
      const dir = stack.pop();
      if (!dir) continue;

      let entries: Awaited<ReturnType<typeof readdir>>;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        // Skip unreadable directories during best-effort discovery.
        continue;
      }

      for (const entry of entries) {
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(fullPath);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
        // Read only the header first; most sessions belong to other repositories.
        const cwd = await readSessionHeaderCwd(fullPath);
        if (cwd && isInsideRepo(cwd)) {
          discovered.add(fullPath);
        }
      }
    }

    let ancestorCursor = currentSessionFile;
    while (ancestorCursor) {
      discovered.add(ancestorCursor);
      const ledger = ancestorCursor === currentSessionFile ? buildCurrentSessionLedgerFromMemory() : await parseSessionLedgerFile(ancestorCursor);
      ancestorCursor = ledger?.parentSession;
    }

    return [...discovered];
  }

  async function maybeSweepRetention(ctx: ExtensionContext, reason: "startup" | "new-snapshots" | "shutdown") {
    const retention = getRetentionSettings();
    if (!retention) return;
    if (reason === "new-snapshots" && newSnapshotsSinceSweep < RETENTION_SWEEP_THRESHOLD) return;
    if (reason === "shutdown" && sweepCompletedThisSession && newSnapshotsSinceSweep < RETENTION_SWEEP_THRESHOLD) return;
    if (!repoRoot) return;
    // Session replacement invalidates ctx after session_shutdown resolves, so reuse
    // the in-flight startup sweep and let shutdown await it before returning.
    if (retentionSweep) return retentionSweep;
    retentionSweep = runRetentionSweep(ctx, reason).finally(() => {
      retentionSweep = undefined;
    });
    return retentionSweep;
  }

  async function runRetentionSweep(ctx: ExtensionContext, reason: "startup" | "new-snapshots" | "shutdown") {
    const retention = getRetentionSettings();
    if (!retention) return;

    const startupBudgetMs = reason === "startup" ? getStartupSweepBudgetMs() : undefined;
    const startedAt = Date.now();

    const budgetExceeded = () => typeof startupBudgetMs === "number" && Date.now() - startedAt > startupBudgetMs;

    const worktreePaths = (await execGitChecked(["worktree", "list", "--porcelain"])).stdout
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => canonicalizePath(line.slice("worktree ".length)));
    const isInsideRepo = (cwd: string) => {
      const target = canonicalizePath(cwd);
      return worktreePaths.some((worktreePath) => isInsideCanonicalPath(target, worktreePath));
    };
    const sessionFiles = await discoverSessionFiles(isInsideRepo);
    if (budgetExceeded()) {
      notify(ctx, `Rewind retention startup sweep skipped after exceeding ${startupBudgetMs}ms budget`, "warning");
      return;
    }

    const ledgers: ParsedSessionLedger[] = [];

    for (const sessionFile of sessionFiles) {
      if (budgetExceeded()) {
        notify(ctx, `Rewind retention startup sweep skipped after exceeding ${startupBudgetMs}ms budget`, "warning");
        return;
      }

      const ledger = sessionFile === currentSessionFile ? buildCurrentSessionLedger(ctx) : await parseSessionLedgerFile(sessionFile);
      if (!ledger?.cwd) continue;
      // parentSession ancestors skip discovery's header filter.
      if (!isInsideRepo(ledger.cwd)) continue;
      ledgers.push(ledger);
    }

    const latestReferenceByCommit = new Map<string, number>();
    const labeledCommits = new Set<string>();
    const currentCommits = new Set<string>();
    const undoCommits = new Set<string>();

    for (const ledger of ledgers) {
      if (budgetExceeded()) {
        notify(ctx, `Rewind retention startup sweep skipped after exceeding ${startupBudgetMs}ms budget`, "warning");
        return;
      }

      for (const reference of ledger.references) {
        const prev = latestReferenceByCommit.get(reference.commitSha) ?? 0;
        if (reference.timestamp > prev) {
          latestReferenceByCommit.set(reference.commitSha, reference.timestamp);
        }
        if (reference.kind === "binding" && retention.pinLabeledEntries && reference.entryId && ledger.labeledEntryIds.has(reference.entryId)) {
          labeledCommits.add(reference.commitSha);
        }
      }

      if (ledger.latestCurrentCommitSha) {
        currentCommits.add(ledger.latestCurrentCommitSha);
      }
      if (ledger.latestUndoCommitSha) {
        undoCommits.add(ledger.latestUndoCommitSha);
      }
    }

    // This session can bind or restore these next without writing them first: a
    // resumed session reuses lastExact for its next prompt. Sweeps in later sessions
    // only see what is written, so the pins end with this session.
    const inMemoryCommits = [
      lastExact?.commitSha,
      activeBranchState.currentCommitSha,
      activeBranchState.undoCommitSha,
      promptCollector?.pendingUserCommitSha,
      ...(promptCollector?.snapshots ?? []),
      pendingTreeState?.currentCommitSha,
      pendingTreeState?.undoCommitSha,
    ].filter((commitSha): commitSha is string => Boolean(commitSha));

    const pinCandidates = [...labeledCommits, ...currentCommits, ...undoCommits, ...inMemoryCommits];
    // A session of a nested repository (submodule, vendored checkout) passes the cwd filter but
    // references commits of its own repository; only commits this repository has may count.
    const existingCommits = await getExistingCommits([...latestReferenceByCommit.keys(), ...pinCandidates]);
    if (budgetExceeded()) {
      notify(ctx, `Rewind retention startup sweep skipped after exceeding ${startupBudgetMs}ms budget`, "warning");
      return;
    }
    const pinnedCommits = new Set(pinCandidates.filter((commitSha) => existingCommits.has(commitSha)));

    let candidates = [...latestReferenceByCommit.entries()]
      .filter(([commitSha]) => existingCommits.has(commitSha) && !pinnedCommits.has(commitSha))
      .sort((left, right) => right[1] - left[1]);

    if (typeof retention.maxAgeDays === "number" && retention.maxAgeDays >= 0) {
      const cutoff = Date.now() - retention.maxAgeDays * 24 * 60 * 60 * 1000;
      candidates = candidates.filter(([, timestamp]) => timestamp >= cutoff);
    }

    if (typeof retention.maxSnapshots === "number" && retention.maxSnapshots >= 0 && candidates.length > retention.maxSnapshots) {
      candidates = candidates.slice(0, retention.maxSnapshots);
    }

    const liveSet = new Set([...pinnedCommits, ...candidates.map(([commitSha]) => commitSha)]);
    const expiredCommits = new Set([...latestReferenceByCommit.keys()].filter((commitSha) => !liveSet.has(commitSha)));
    // Nothing to keep or drop: leave the sweep pending so a later one in this session still runs.
    if (liveSet.size === 0 && expiredCommits.size === 0) {
      return;
    }
    await rewriteStore([...liveSet], expiredCommits);

    // Skip gc on background startup sweeps to avoid racing with concurrent snapshot creation
    if (reason !== "startup") {
      try {
        const result = await pi.exec("git", ["gc", "--auto"]);
        if (result.code !== 0) {
          throw new Error(result.stderr.trim() || `git gc --auto failed with code ${result.code}`);
        }
      } catch {
        // Best effort only; retention reachability rewrite already completed.
      }
    }

    newSnapshotsSinceSweep = 0;
    sweepCompletedThisSession = true;
    updateStatus(ctx);
  }

  let activeContext: ExtensionContext | undefined;

  async function checkpointEntry(ctx: ExtensionContext, entryId: string) {
    syncSessionIdentity(ctx);
    if (!isGitRepo) return;
    const entry = ctx.sessionManager.getEntry(entryId) as SessionLikeEntry | undefined;
    if (!isRestorableTreeEntry(entry)) return;
    if (entryToCommit.has(entryId)) return;

    const currentCommitSha = await ensureSnapshotForCurrentWorktree();
    appendRewindOp(ctx, {
      v: RETENTION_VERSION,
      snapshots: [currentCommitSha],
      bindings: [[entryId, 0]],
    });
    await reconstructState(ctx);
    updateStatus(ctx);
  }

  async function initializeForSession(ctx: ExtensionContext) {
    activeContext = ctx;
    await releaseSnapshotIndex();
    resetState();
    syncSessionIdentity(ctx);

    try {
      const result = await pi.exec("git", ["rev-parse", "--is-inside-work-tree"]);
      isGitRepo = result.code === 0 && result.stdout.trim() === "true";
    } catch {
      // Treat git probing failures as non-git context for this session.
      isGitRepo = false;
    }

    if (!isGitRepo) {
      updateStatus(ctx);
      return;
    }

    await getRepoRoot(pi.exec);
    try {
      await reconstructState(ctx);
    } catch (error) {
      if (!(error instanceof UnsupportedSubmoduleStateError)) throw error;
      notify(ctx, `Rewind unavailable: ${error.message}`, "warning");
    }
    updateStatus(ctx);
    maybeSweepRetention(ctx, "startup").catch((error) => {
      notify(ctx, `Rewind retention startup sweep failed: ${error instanceof Error ? error.message : String(error)}`, "warning");
    });
  }

  pi.events.on("rewind:fork-preference", (data) => {
    if (!data || typeof data !== "object") return;
    if (!("mode" in data) || data.mode !== "conversation-only") return;
    if (!("source" in data) || typeof data.source !== "string") return;
    if (!FORK_PREFERENCE_SOURCE_ALLOWLIST.has(data.source)) return;
    forceConversationOnlyOnNextFork = true;
    forceConversationOnlySource = data.source;
  });

  pi.events.on("rewind:checkpoint-entry", (data) => {
    if (!data || typeof data !== "object") return;
    if (!("source" in data) || typeof data.source !== "string") return;
    if (!CHECKPOINT_SOURCE_ALLOWLIST.has(data.source)) return;
    if (!("entryId" in data) || typeof data.entryId !== "string") return;
    const ctx = activeContext;
    if (!ctx) return;

    return checkpointEntry(ctx, data.entryId).catch((error) => {
      notify(ctx, `Rewind: failed to checkpoint ${data.entryId} (${error instanceof Error ? error.message : String(error)})`, "warning");
    });
  });

  pi.on("before_agent_start", async (event) => {
    // Pi before 1.2 sends no messageType, and those events always carry a prompt.
    activePromptText = event.messageType === "custom" ? null : event.prompt;
  });

  pi.on("session_start", async (event, ctx) => {
    await initializeForSession(ctx);

    if (event.reason !== "fork" || !event.previousSessionFile || !isGitRepo) {
      return;
    }

    const previousLedger = await parseSessionLedgerFile(event.previousSessionFile);
    const pendingFork = previousLedger?.latestForkPending;
    if (!pendingFork) {
      return;
    }

    if (!(await commitExists(pendingFork.current))) {
      return;
    }

    const snapshots = [pendingFork.current];
    const data: RewindOpData = { v: RETENTION_VERSION, snapshots, current: 0 };

    if (pendingFork.undo && (await commitExists(pendingFork.undo))) {
      data.snapshots.push(pendingFork.undo);
      data.undo = 1;
    }

    appendRewindOp(ctx, data);
    await reconstructState(ctx);
    updateStatus(ctx);
  });

  pi.on("session_tree", async (event, ctx) => {
    syncSessionIdentity(ctx);
    if (!isGitRepo || !pendingTreeState) {
      await reconstructState(ctx);
      updateStatus(ctx);
      return;
    }

    const snapshots = [pendingTreeState.currentCommitSha];
    const data: RewindOpData = { v: RETENTION_VERSION, snapshots, current: 0 };
    if (pendingTreeState.undoCommitSha) {
      data.snapshots.push(pendingTreeState.undoCommitSha);
      data.undo = 1;
    }
    if (event.summaryEntry?.id) {
      data.bindings = [[event.summaryEntry.id, 0]];
    }

    appendRewindOp(ctx, data);
    pendingTreeState = null;
    await reconstructState(ctx);
    updateStatus(ctx);
  });

  pi.on("session_compact", async (event, ctx) => {
    syncSessionIdentity(ctx);
    if (!isGitRepo) return;

    let currentCommitSha = activeBranchState.currentCommitSha;
    if (!currentCommitSha) {
      currentCommitSha = await ensureSnapshotForCurrentWorktree();
    }

    appendRewindOp(ctx, {
      v: RETENTION_VERSION,
      snapshots: [currentCommitSha],
      bindings: [[event.compactionEntry.id, 0]],
    });
    await reconstructState(ctx);
    updateStatus(ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    syncSessionIdentity(ctx);
    try {
      if (isGitRepo) await maybeSweepRetention(ctx, "shutdown");
    } finally {
      await releaseSnapshotIndex();
    }
  });

  pi.on("turn_start", async (event, ctx) => {
    if (!isGitRepo) return;
    if (event.turnIndex !== 0) return;

    try {
      const startBranchLength = ctx.sessionManager.getBranch().length;
      const { treeSha } = await captureWorktreeTree();
      const commitSha = await ensureSnapshotForTree(treeSha);
      // pi appends the prompt's user entry after turn_start, so turn_end binds this snapshot to it.
      // Runs started by an extension message or a retry add no user entry and bind nothing.
      promptCollector = {
        snapshots: [],
        bindings: [],
        promptText: activePromptText ?? undefined,
        pendingUserCommitSha: commitSha,
        startBranchLength,
      };
    } catch (error) {
      promptCollector = null;
      notify(ctx, `Rewind: failed to capture start snapshot (${error instanceof Error ? error.message : String(error)})`, "warning");
    }
  });

  pi.on("turn_end", async (event, ctx) => {
    if (!isGitRepo || !promptCollector) return;

    try {
      const branchEntries = ctx.sessionManager.getBranch() as SessionLikeEntry[];
      bindPendingPromptUser(branchEntries, promptCollector);
      // The run's own user entry lands in turn 0; a steer in a later turn must not take the run's start snapshot.
      promptCollector.pendingUserCommitSha = undefined;

      if (event.message.role !== "assistant") return;

      const assistantEntry = findAssistantEntryForTurn(branchEntries, event.message);
      if (!assistantEntry) return;

      const { treeSha } = await captureWorktreeTree();
      const commitSha = await ensureSnapshotForTree(treeSha);
      addBindingToCollector(promptCollector, assistantEntry.id, commitSha);
    } catch (error) {
      notify(ctx, `Rewind: failed to capture assistant snapshot (${error instanceof Error ? error.message : String(error)})`, "warning");
    }
  });

  pi.on("agent_end", async (_event, ctx) => {
    if (!isGitRepo || !promptCollector) return;

    try {
      bindPendingPromptUser(ctx.sessionManager.getBranch() as SessionLikeEntry[], promptCollector);
      appendRewindTurn(ctx, promptCollector);
      await reconstructState(ctx);
      updateStatus(ctx);
      await maybeSweepRetention(ctx, "new-snapshots");
    } catch (error) {
      notify(ctx, `Rewind: failed to finalize rewind turn (${error instanceof Error ? error.message : String(error)})`, "warning");
    } finally {
      promptCollector = null;
      activePromptText = null;
    }
  });

  pi.on("session_before_fork", async (event, ctx) => {
    const shouldForceConversationOnly = forceConversationOnlyOnNextFork;
    const forcedBySource = forceConversationOnlySource;
    forceConversationOnlyOnNextFork = false;
    forceConversationOnlySource = null;

    if (!isGitRepo) return;

    try {
      if (!ctx.hasUI) {
        const nextState = { currentCommitSha: await ensureSnapshotForCurrentWorktree() };
        appendForkPendingState(nextState);
        return;
      }

      const targetCommitSha = await resolveEntrySnapshotWithLineage(event.entryId);
      const hasUndo = Boolean(activeBranchState.undoCommitSha && (await commitExists(activeBranchState.undoCommitSha)));

      if (shouldForceConversationOnly) {
        const nextState = { currentCommitSha: await ensureSnapshotForCurrentWorktree() };
        appendForkPendingState(nextState);
        notify(ctx, `Rewind: using conversation-only fork (keep current files)${forcedBySource ? ` (${forcedBySource})` : ""}`);
        return;
      }

      const options = ["Conversation only (keep current files)"];
      if (targetCommitSha) {
        options.push("Restore all (files + conversation)", "Code only (restore files, keep conversation)");
      }
      if (hasUndo) {
        options.push("Undo last file rewind");
      }

      const choice = await ctx.ui.select("Restore Options", options);
      if (!choice) {
        notify(ctx, "Rewind cancelled");
        return { cancel: true };
      }

      if (choice === "Undo last file rewind") {
        const restore = await restoreCommitExactly(activeBranchState.undoCommitSha!);
        const nextState = {
          currentCommitSha: activeBranchState.undoCommitSha!,
          undoCommitSha: restore.undoCommitSha,
        };
        appendForkPendingState(nextState);
        notify(ctx, "Files restored to before last rewind");
        return;
      }

      if (choice === "Conversation only (keep current files)") {
        const nextState = { currentCommitSha: await ensureSnapshotForCurrentWorktree() };
        appendForkPendingState(nextState);
        return;
      }

      if (!targetCommitSha) {
        notify(ctx, "No exact rewind point available for that entry", "error");
        return { cancel: true };
      }

      const restore = await restoreCommitExactly(targetCommitSha);
      const nextState = {
        currentCommitSha: targetCommitSha,
        undoCommitSha: restore.undoCommitSha,
      };
      appendForkPendingState(nextState);
      notify(ctx, "Files restored from rewind point");

      if (choice === "Code only (restore files, keep conversation)") {
        return { skipConversationRestore: true };
      }
    } catch (error) {
      notify(ctx, `Rewind failed before fork: ${error instanceof Error ? error.message : String(error)}`, "error");
      return { cancel: true };
    }
  });

  pi.on("session_before_tree", async (event, ctx) => {
    if (!isGitRepo) return;

    try {
      if ((globalThis as typeof globalThis & { __boomerangCollapseInProgress?: boolean }).__boomerangCollapseInProgress === true) {
        pendingTreeState = { currentCommitSha: await ensureSnapshotForCurrentWorktree() };
        return;
      }

      if (!ctx.hasUI) return;

      const targetEntry = ctx.sessionManager.getEntry(event.preparation.targetId) as SessionLikeEntry | undefined;
      const targetCommitSha = isRestorableTreeEntry(targetEntry)
        ? await resolveEntrySnapshotWithLineage(event.preparation.targetId, currentSessionFile)
        : undefined;
      const hasUndo = Boolean(activeBranchState.undoCommitSha && (await commitExists(activeBranchState.undoCommitSha)));

      const options = ["Keep current files"];
      if (targetCommitSha) {
        options.push("Restore files to that point");
      }
      if (hasUndo) {
        options.push("Undo last file rewind");
      }
      options.push("Cancel navigation");

      const choice = await ctx.ui.select("Restore Options", options);
      if (!choice || choice === "Cancel navigation") {
        notify(ctx, "Navigation cancelled");
        return { cancel: true };
      }

      if (choice === "Undo last file rewind") {
        const restore = await restoreCommitExactly(activeBranchState.undoCommitSha!);
        const snapshots = [activeBranchState.undoCommitSha!];
        const data: RewindOpData = { v: RETENTION_VERSION, snapshots, current: 0 };
        if (restore.undoCommitSha) {
          data.snapshots.push(restore.undoCommitSha);
          data.undo = 1;
        }
        appendRewindOp(ctx, data);
        notify(ctx, "Files restored to before last rewind");
        await reconstructState(ctx);
        return { cancel: true };
      }

      if (choice === "Keep current files") {
        pendingTreeState = { currentCommitSha: await ensureSnapshotForCurrentWorktree() };
        return;
      }

      if (!targetCommitSha) {
        notify(ctx, "Exact file rewind is only available for user, assistant, custom message, compaction, and summary nodes", "error");
        return { cancel: true };
      }

      const restore = await restoreCommitExactly(targetCommitSha);
      pendingTreeState = {
        currentCommitSha: targetCommitSha,
        undoCommitSha: restore.undoCommitSha,
      };
      notify(ctx, "Files restored to rewind point");
    } catch (error) {
      pendingTreeState = null;
      notify(ctx, `Rewind failed before tree navigation: ${error instanceof Error ? error.message : String(error)}`, "error");
      return { cancel: true };
    }
  });
}
