import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  getClaudeCredentialPaths,
  getClaudeRootCandidates,
  getClaudeRoots,
  getConfiguredClaudeRoots,
  getConfiguredCodexHomes,
  getCodexConfigPaths,
  getCodexHomeCandidates,
  getCodexHomes,
  getCodexSessionsDirs,
  getClaudeProjectsDirs,
  getHomeDir,
  getLiteLLMModelPricesPath,
} from "../config/paths";
import type { AppVariantInfo } from "./appIdentity";
import { parseMigrationState } from "../portable/migration";

const execFileAsync = promisify(execFile);

export type SystemAgentStatus = "connected" | "detected" | "not_found";
export type SystemPathKind = "file" | "folder";
export type SystemPathSource = "env" | "settings" | "wsl" | "default";
export type SystemDataCategoryId = "logs" | "credentials" | "config" | "cache";
export type PortableMigrationStatus = "pending" | "running" | "complete" | "failed";

export interface SystemDataContext {
  homeDir?: string;
  appConfigDir?: string;
  env?: Record<string, string | undefined>;
  now?: Date;
  quickStatsLoadDurationMs?: number | null;
  appVariant?: AppVariantInfo;
  claudeRoots?: string[];
  codexHomes?: string[];
  wslClaudeRoots?: string[];
  wslCodexHomes?: string[];
}

export interface SystemDataPath {
  id: string;
  label: string;
  category: SystemDataCategoryId;
  kind: SystemPathKind;
  path: string;
  exists: boolean;
  fileCount: number;
  totalBytes: number;
  lastModifiedAt: string | null;
  openPath: string | null;
  source?: SystemPathSource;
  active?: boolean;
}

export interface SystemAgentData {
  id: string;
  name: string;
  vendor: string;
  logo: string;
  status: SystemAgentStatus;
  paths: SystemDataPath[];
  totals: SystemDataTotals;
}

export interface SystemDataTotals {
  fileCount: number;
  totalBytes: number;
  lastModifiedAt: string | null;
}

export interface SystemDataCategory {
  id: SystemDataCategoryId;
  label: string;
  fileCount: number;
  totalBytes: number;
}

export interface SystemAppData {
  name: "QuotaBar";
  variant: AppVariantInfo;
  portableMigrationStatus: PortableMigrationStatus | null;
  portableDataReady: boolean;
  paths: SystemDataPath[];
  totals: SystemDataTotals;
}

export interface SystemDataReport {
  generatedAt: string;
  scanDurationMs: number;
  quickStatsLoadDurationMs: number | null;
  agents: SystemAgentData[];
  app: SystemAppData;
  categories: SystemDataCategory[];
  totals: SystemDataTotals;
}

export interface CodexHomeSuggestion {
  path: string;
  label: string;
  source: "wsl";
  hasAuth: boolean;
  hasSessions: boolean;
}

export interface ClaudeRootSuggestion {
  path: string;
  label: string;
  source: "wsl";
  hasCredentials: boolean;
  hasProjects: boolean;
}

export interface SystemPathDiagnosticsOptions {
  settings?: {
    claudeRoots?: string[];
    codexHomes?: string[];
  };
  env?: Record<string, string | undefined>;
  platform?: string;
  homeDir?: string;
}

export interface SystemPathDiagnostics {
  info: string[];
  debug: string[];
}

export interface WslAgentDiscovery {
  platform: string;
  available: boolean;
  hosts: string[];
  durationMs: number;
  distros: string[];
  claudeRoots: ClaudeRootSuggestion[];
  codexHomes: CodexHomeSuggestion[];
}

interface PathSpec {
  id: string;
  label: string;
  category: SystemDataCategoryId;
  kind: SystemPathKind;
  path: string;
  source?: SystemPathSource;
  boundaryRoot?: string;
  excludedPaths?: string[];
}

const MAX_MIGRATION_STATE_BYTES = 64 * 1024;

const CATEGORY_LABELS: Record<SystemDataCategoryId, string> = {
  logs: "Logs & Sessions",
  credentials: "Credentials",
  config: "Configuration",
  cache: "Cache",
};

export async function collectSystemData(context: SystemDataContext = {}): Promise<SystemDataReport> {
  const scanStartedAtMs = Date.now();
  const generatedAt = (context.now ?? new Date()).toISOString();
  const agentSpecs = buildAgentSpecs(context);
  const agents = await Promise.all(agentSpecs.map(async (agent) => {
    const paths = markActiveAgentPaths(agent.id, await scanSpecs(agent.paths));
    return {
      id: agent.id,
      name: agent.name,
      vendor: agent.vendor,
      logo: agent.logo,
      status: resolveAgentStatus(paths),
      paths,
      totals: sumPaths(paths),
    };
  }));
  const appDir = resolveAppConfigDir(context);
  const portableState = await readPortableDataState(appDir);
  const app = {
    name: "QuotaBar" as const,
    variant: context.appVariant ?? { id: "development" as const, label: "Development" },
    portableMigrationStatus: portableState.status,
    portableDataReady: portableState.ready,
    paths: await scanSpecs(buildAppSpecs(context)),
    totals: emptyTotals(),
  };
  app.totals = sumPaths(app.paths);

  const allPaths = [...agents.flatMap((agent) => agent.paths), ...app.paths];
  const categories = categoryTotals(allPaths);

  return {
    generatedAt,
    scanDurationMs: Math.max(0, Date.now() - scanStartedAtMs),
    quickStatsLoadDurationMs: normalizeDurationMs(context.quickStatsLoadDurationMs),
    agents,
    app,
    categories,
    totals: sumPaths(allPaths),
  };
}

export function findOpenableSystemPath(report: SystemDataReport, requestedPath: string): string | null {
  const requestedKey = pathKey(requestedPath);
  for (const item of allReportPaths(report)) {
    if (item.exists && pathKey(item.path) === requestedKey) return item.path;
    if (!item.openPath) continue;
    if (pathKey(item.openPath) === requestedKey) return item.openPath;
  }
  return null;
}

export async function discoverWslAgentRoots(platform = process.platform): Promise<WslAgentDiscovery> {
  const startedAtMs = Date.now();
  if (platform !== "win32") {
    return { platform, available: false, hosts: [], durationMs: Math.max(0, Date.now() - startedAtMs), distros: [], claudeRoots: [], codexHomes: [] };
  }
  const hosts = ["\\\\wsl.localhost", "\\\\wsl$"];
  const distros = await listWslDistros(hosts);
  const [claudeRoots, codexHomes] = await Promise.all([
    scanClaudeWslRoots(distros, hosts),
    scanCodexWslHomes(distros, hosts),
  ]);
  return {
    platform,
    available: distros.length > 0,
    hosts,
    durationMs: Math.max(0, Date.now() - startedAtMs),
    distros,
    claudeRoots,
    codexHomes,
  };
}

async function scanCodexWslHomes(distros: string[], hosts: string[]): Promise<CodexHomeSuggestion[]> {
  const suggestions: CodexHomeSuggestion[] = [];
  const seen = new Set<string>();
  for (const host of hosts) {
    for (const distro of distros) {
      const homeRoot = path.win32.join(host, distro, "home");
      let users: string[];
      try {
        users = await fs.readdir(homeRoot);
      } catch {
        continue;
      }
      for (const user of users) {
        const codexHome = path.win32.join(homeRoot, user, ".codex");
        const key = `${distro}\\${user}`.toLowerCase();
        if (seen.has(key)) continue;
        const hasAuth = await existsAsFile(path.win32.join(codexHome, "auth.json"));
        const hasSessions = await existsAsDirectory(path.win32.join(codexHome, "sessions"))
          || await existsAsDirectory(path.win32.join(codexHome, "archived_sessions"));
        if (!hasAuth && !hasSessions) continue;
        seen.add(key);
        suggestions.push({
          path: codexHome,
          label: `${distro} / ${user}`,
          source: "wsl",
          hasAuth,
          hasSessions,
        });
      }
    }
  }
  return suggestions;
}

async function scanClaudeWslRoots(distros: string[], hosts: string[]): Promise<ClaudeRootSuggestion[]> {
  const suggestions: ClaudeRootSuggestion[] = [];
  const seen = new Set<string>();
  for (const host of hosts) {
    for (const distro of distros) {
      const homeRoot = path.win32.join(host, distro, "home");
      let users: string[];
      try {
        users = await fs.readdir(homeRoot);
      } catch {
        continue;
      }
      for (const user of users) {
        for (const relRoot of [".claude", path.win32.join(".config", "claude")]) {
          const claudeRoot = path.win32.join(homeRoot, user, relRoot);
          const key = `${distro}\\${user}\\${relRoot}`.toLowerCase();
          if (seen.has(key)) continue;
          const hasCredentials = await existsAsFile(path.win32.join(claudeRoot, ".credentials.json"));
          const hasProjects = await existsAsDirectory(path.win32.join(claudeRoot, "projects"));
          if (!hasCredentials && !hasProjects) continue;
          seen.add(key);
          suggestions.push({
            path: claudeRoot,
            label: `${distro} / ${user} / ${relRoot.replace(/\\/g, "/")}`,
            source: "wsl",
            hasCredentials,
            hasProjects,
          });
        }
      }
    }
  }
  return suggestions;
}

export function formatSystemPathDiagnostics(
  report: SystemDataReport,
  options: SystemPathDiagnosticsOptions = {},
): SystemPathDiagnostics {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const settings = options.settings ?? {};
  const info = [
    `Agent path summary: ${report.agents.map((agent) => `${agent.name} ${agent.status}`).join(", ")}`,
    `Agent paths: platform=${platform} home=${options.homeDir ?? getHomeDir()} scan=${report.scanDurationMs}ms`,
    `Agent paths: settings claudeRoots=${formatPathList(settings.claudeRoots)} codexHomes=${formatPathList(settings.codexHomes)} env CLAUDE_CONFIG_DIR=${env.CLAUDE_CONFIG_DIR?.trim() ? "set" : "unset"} CODEX_HOME=${env.CODEX_HOME?.trim() ? "set" : "unset"}`,
  ];
  const debug: string[] = [];

  for (const agent of report.agents) {
    const activeCredential = agent.paths.find((item) => item.category === "credentials" && item.active);
    if (activeCredential) {
      info.push(
        `Agent paths: ${agent.name} liveAuth=${activeCredential.path} source=${activeCredential.source ?? "unknown"} status=${activeCredential.exists ? "exists" : "missing"}`,
      );
    }
    const logPaths = agent.paths.filter((item) => item.category === "logs" && item.exists);
    info.push(
      `Agent paths: ${agent.name} sessions included=${logPaths.length} files=${logPaths.reduce((sum, item) => sum + item.fileCount, 0)} size=${formatBytes(logPaths.reduce((sum, item) => sum + item.totalBytes, 0))}`,
    );
    for (const item of agent.paths) {
      debug.push(
        `Agent path: ${agent.name} ${item.label} ${item.exists ? "exists" : "missing"} source=${item.source ?? "unknown"} active=${item.active === true} files=${item.fileCount} size=${formatBytes(item.totalBytes)} path=${item.path}`,
      );
    }
  }
  return { info, debug };
}

export function formatWslSuggestionDiagnostics(
  label: string,
  suggestions: Array<CodexHomeSuggestion | ClaudeRootSuggestion>,
  platform = process.platform,
): string[] {
  if (platform !== "win32") return [`WSL discovery: ${label} skipped platform=${platform}`];
  if (suggestions.length === 0) return [`WSL discovery: ${label} found=0`];
  return [
    `WSL discovery: ${label} found=${suggestions.length}`,
    ...suggestions.map((item) =>
      `WSL discovery: ${label} ${item.label} ${formatSuggestionFlags(item)} path=${item.path}`,
    ),
  ];
}

export function formatWslDiscoveryDiagnostics(discovery: WslAgentDiscovery): string[] {
  if (discovery.platform !== "win32") {
    return [`WSL discovery: skipped platform=${discovery.platform}`];
  }
  const distros = discovery.distros.filter(isUserWslDistro);
  const hosts = discovery.hosts?.length ? ` hosts=${formatPathList(discovery.hosts)}` : "";
  const duration = Number.isFinite(discovery.durationMs) ? ` duration=${Math.max(0, Math.round(discovery.durationMs))}ms` : "";
  return [
    `WSL discovery: available=${distros.length > 0}${hosts} distros=${formatPathList(distros)}${duration}`,
    ...formatWslSuggestionDiagnostics("Claude roots", discovery.claudeRoots, discovery.platform),
    ...formatWslSuggestionDiagnostics("Codex homes", discovery.codexHomes, discovery.platform),
  ];
}

async function listWslDistros(hosts: string[]): Promise<string[]> {
  const names = new Set<string>();
  for (const host of hosts) {
    try {
      for (const name of await fs.readdir(host)) {
        if (isUserWslDistro(name)) names.add(name);
      }
    } catch {
      // Some Windows builds allow direct distro UNC access but not host listing.
    }
  }
  try {
    const { stdout } = await execFileAsync("wsl.exe", ["-l", "-q"], {
      encoding: "buffer",
      timeout: 3_000,
      windowsHide: true,
    });
    const text = Buffer.isBuffer(stdout)
      ? stdout.toString("utf16le").replace(/\0/g, "")
      : String(stdout);
    for (const line of text.split(/\r?\n/)) {
      const name = line.replace(/^\uFEFF/, "").trim();
      if (isUserWslDistro(name)) names.add(name);
    }
  } catch {
    // WSL is optional; manual paths still work when discovery is unavailable.
  }
  return [...names];
}

function isUserWslDistro(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  return normalized.length > 0
    && !normalized.startsWith(".")
    && normalized !== "docker-desktop"
    && normalized !== "docker-desktop-data";
}

function buildAgentSpecs(context: SystemDataContext): Array<{
  id: string;
  name: string;
  vendor: string;
  logo: string;
  paths: PathSpec[];
}> {
  const home = context.homeDir ?? getHomeDir();
  const env = context.env ?? process.env;
  const savedClaudeRoots = context.claudeRoots ?? (context.homeDir || context.appConfigDir || context.env ? [] : getConfiguredClaudeRoots());
  const savedCodexHomes = context.codexHomes ?? (context.homeDir || context.appConfigDir || context.env ? [] : getConfiguredCodexHomes());
  const wslClaudeRoots = context.wslClaudeRoots ?? [];
  const wslCodexHomes = context.wslCodexHomes ?? [];
  const pathContext = {
    homeDir: home,
    env,
    claudeRoots: [...savedClaudeRoots, ...wslClaudeRoots],
    codexHomes: [...savedCodexHomes, ...wslCodexHomes],
  };
  const claudeRootCandidates = getClaudeRootCandidates(pathContext);
  const claudeSources = buildRootSources(
    parseConfiguredPathList(env.CLAUDE_CONFIG_DIR, home),
    savedClaudeRoots,
    wslClaudeRoots,
    [path.join(home, ".claude"), path.join(home, ".config", "claude")],
  );
  const claudeRoots = uniquePaths([...getClaudeRoots(pathContext), ...claudeRootCandidates]);
  const claudeCredentialPaths = uniquePaths([
    ...getClaudeCredentialPaths(pathContext),
    ...claudeRootCandidates.map((root) => path.join(root, ".credentials.json")),
  ]);
  const claudeConfigs = uniquePaths(claudeRootCandidates.map((root) => path.join(root, "settings.json")));
  const claudeProjects = uniquePaths([
    ...getClaudeProjectsDirs(pathContext),
    ...claudeRootCandidates.map((root) => path.join(root, "projects")),
  ]);
  const codexHomeCandidates = getCodexHomeCandidates(pathContext);
  const codexSources = buildRootSources(
    parseConfiguredPathList(env.CODEX_HOME, home),
    savedCodexHomes,
    wslCodexHomes,
    [path.join(home, ".codex")],
  );
  const codexHomes = uniquePaths([...getCodexHomes(pathContext), ...codexHomeCandidates]);
  const codexSessions = uniquePaths([
    ...getCodexSessionsDirs(pathContext),
    ...codexHomeCandidates.map((codexHome) => path.join(codexHome, "sessions")),
  ]);
  const codexConfigs = uniquePaths([
    ...getCodexConfigPaths(pathContext),
    ...codexHomeCandidates.map((codexHome) => path.join(codexHome, "config.toml")),
  ]);

  return [
    {
      id: "claude",
      name: "Claude Code",
      vendor: "Anthropic",
      logo: "../../logos/claude.png",
      paths: [
        ...claudeCredentialPaths.map((credentialsPath, index) => ({
          id: `claude-credentials-${index + 1}`,
          label: claudeRoots.length > 1 ? `Credentials ${index + 1}` : "Credentials",
          category: "credentials" as const,
          kind: "file" as const,
          path: credentialsPath,
          source: sourceForRoot(path.dirname(credentialsPath), claudeSources),
        })),
        ...claudeConfigs.map((configPath, index) => ({
          id: `claude-config-${index + 1}`,
          label: claudeConfigs.length > 1 ? `Config ${index + 1}` : "Config",
          category: "config" as const,
          kind: "file" as const,
          path: configPath,
          source: sourceForRoot(path.dirname(configPath), claudeSources),
        })),
        ...claudeProjects.map((projectDir, index) => ({
          id: `claude-projects-${index + 1}`,
          label: claudeProjects.length > 1 ? `Projects ${index + 1}` : "Projects",
          category: "logs" as const,
          kind: "folder" as const,
          path: projectDir,
          source: sourceForRoot(path.dirname(projectDir), claudeSources),
        })),
      ],
    },
    {
      id: "codex",
      name: "Codex",
      vendor: "OpenAI",
      logo: "../../logos/codex.png",
      paths: [
        ...codexHomes.map((codexHome, index) => ({
          id: `codex-auth-${index + 1}`,
          label: codexHomes.length > 1 ? `Auth ${index + 1}` : "Auth",
          category: "credentials" as const,
          kind: "file" as const,
          path: path.join(codexHome, "auth.json"),
          source: sourceForRoot(codexHome, codexSources),
        })),
        ...codexConfigs.map((configPath, index) => ({
          id: `codex-config-${index + 1}`,
          label: codexConfigs.length > 1 ? `Config ${index + 1}` : "Config",
          category: "config" as const,
          kind: "file" as const,
          path: configPath,
          source: sourceForRoot(path.dirname(configPath), codexSources),
        })),
        ...codexSessions.map((sessionsDir, index) => ({
          id: `codex-sessions-${index + 1}`,
          label: codexSessions.length > 1 ? `Sessions ${index + 1}` : "Sessions",
          category: "logs" as const,
          kind: "folder" as const,
          path: sessionsDir,
          source: sourceForRoot(path.dirname(sessionsDir), codexSources),
        })),
      ],
    },
  ];
}

function buildAppSpecs(context: SystemDataContext): PathSpec[] {
  const appDir = resolveAppConfigDir(context);
  const migrationPath = path.join(appDir, "usage", "migration-state.json");
  const specs: PathSpec[] = [
    { id: "app-settings",          label: "Settings",          category: "config", kind: "file",   path: path.join(appDir, "settings.json") },
    { id: "app-log",               label: "App Log",           category: "logs",   kind: "file",   path: path.join(appDir, "quotabar.log") },
    { id: "app-notification-log",  label: "Notification Log",  category: "logs",   kind: "file",   path: path.join(appDir, "notifications.log") },
    { id: "app-cache",             label: "Usage Cache",       category: "cache",  kind: "file",   path: path.join(appDir, "cache", "usage-snapshots.json") },
    { id: "app-fx-cache",          label: "FX Cache",          category: "cache",  kind: "file",   path: path.join(appDir, "cache", "fx-rates.json") },
    { id: "app-fx-status",         label: "FX Status",         category: "cache",  kind: "file",   path: path.join(appDir, "cache", "fx-status.json") },
    { id: "app-litellm-prices",    label: "LiteLLM Model Prices", category: "cache", kind: "file", path: getLiteLLMModelPricesPathForContext(context, appDir) },
    { id: "app-litellm-status",    label: "LiteLLM Status",    category: "cache",  kind: "file",   path: path.join(appDir, "cache", "litellm-status.json") },
    { id: "app-window-history",    label: "Window History",    category: "cache",  kind: "file",   path: path.join(appDir, "window-history.json") },
    { id: "app-window-ratio",      label: "Window Ratio",      category: "cache",  kind: "file",   path: path.join(appDir, "window-ratio.json") },
    { id: "app-bonus-state",       label: "Bonus State",       category: "cache",  kind: "file",   path: path.join(appDir, "bonus-state.json") },
    { id: "app-notification-state",label: "Notification State",category: "cache",  kind: "file",   path: path.join(appDir, "notification-state.json") },
    { id: "app-debug",             label: "Debug Logs",        category: "logs",   kind: "folder", path: path.join(appDir, "debug") },
    { id: "app-portable-usage",    label: "Usage Store",       category: "cache",  kind: "folder", path: path.join(appDir, "usage"), excludedPaths: [migrationPath] },
    { id: "app-portable-quota",    label: "Quota Snapshots",   category: "cache",  kind: "folder", path: path.join(appDir, "quota") },
    { id: "app-portable-migration", label: "Migration State",  category: "config", kind: "file",   path: migrationPath },
    { id: "app-portable-pending-import", label: "Pending Import", category: "config", kind: "file", path: path.join(appDir, "pending-import.json") },
  ];
  return specs.map((spec) => ({ ...spec, boundaryRoot: appDir }));
}

function resolveAppConfigDir(context: SystemDataContext): string {
  return context.appConfigDir ?? path.join(context.homeDir ?? getHomeDir(), ".quotabar-win");
}

export async function readPortableDataState(
  appDir: string,
): Promise<{ status: PortableMigrationStatus | null; ready: boolean }> {
  const statePath = path.join(appDir, "usage", "migration-state.json");
  try {
    if (!await isSafePathWithinRoot(statePath, appDir)) return { status: null, ready: false };
    const before = await fs.lstat(statePath);
    if (!before.isFile() || before.isSymbolicLink() || before.size > MAX_MIGRATION_STATE_BYTES) {
      return { status: null, ready: false };
    }
    const raw = await fs.readFile(statePath, "utf8");
    const after = await fs.lstat(statePath);
    if (!sameFileSnapshot(before, after) || !after.isFile() || after.isSymbolicLink()) {
      return { status: null, ready: false };
    }
    const state = parseMigrationState(JSON.parse(raw)).state;
    if (!state) return { status: null, ready: false };
    return { status: state.status, ready: state.status === "complete" };
  } catch {
    return { status: null, ready: false };
  }
}

function sameFileSnapshot(left: import("node:fs").Stats, right: import("node:fs").Stats): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeMs === right.mtimeMs;
}

function getLiteLLMModelPricesPathForContext(context: SystemDataContext, appDir: string): string {
  return context.appConfigDir
    ? path.join(appDir, "cache", "litellm-model-prices.json")
    : getLiteLLMModelPricesPath();
}

async function scanSpecs(specs: PathSpec[]): Promise<SystemDataPath[]> {
  return Promise.all(specs.map(scanSpec));
}

async function scanSpec(spec: PathSpec): Promise<SystemDataPath> {
  const { boundaryRoot, excludedPaths, ...reportedSpec } = spec;
  if (boundaryRoot && !await isSafePathWithinRoot(spec.path, boundaryRoot)) {
    return missingSystemPath(reportedSpec);
  }
  let stats = spec.kind === "folder"
    ? await scanFolder(spec.path, excludedPaths)
    : await scanFile(spec.path);
  if (boundaryRoot && !await isSafePathWithinRoot(spec.path, boundaryRoot)) {
    stats = { exists: false, ...emptyTotals() };
  }
  return {
    ...reportedSpec,
    path: path.resolve(spec.path),
    exists: stats.exists,
    fileCount: stats.fileCount,
    totalBytes: stats.totalBytes,
    lastModifiedAt: stats.lastModifiedAt,
    openPath: stats.exists ? openTarget(spec.path, spec.kind) : null,
  };
}

function missingSystemPath(spec: Omit<PathSpec, "boundaryRoot" | "excludedPaths">): SystemDataPath {
  return {
    ...spec,
    path: path.resolve(spec.path),
    exists: false,
    ...emptyTotals(),
    openPath: null,
  };
}

async function scanFile(filePath: string): Promise<SystemDataTotals & { exists: boolean }> {
  try {
    const stat = await fs.lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return { exists: false, ...emptyTotals() };
    return {
      exists: true,
      fileCount: 1,
      totalBytes: stat.size,
      lastModifiedAt: stat.mtime.toISOString(),
    };
  } catch {
    return { exists: false, ...emptyTotals() };
  }
}

async function existsAsFile(filePath: string): Promise<boolean> {
  try {
    return (await fs.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function existsAsDirectory(folderPath: string): Promise<boolean> {
  try {
    return (await fs.stat(folderPath)).isDirectory();
  } catch {
    return false;
  }
}

async function scanFolder(
  folderPath: string,
  excludedPaths: readonly string[] = [],
): Promise<SystemDataTotals & { exists: boolean }> {
  try {
    const stat = await fs.lstat(folderPath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return { exists: false, ...emptyTotals() };
  } catch {
    return { exists: false, ...emptyTotals() };
  }
  const totals = await scanFolderContents(folderPath, new Set(excludedPaths.map(pathKey)));
  return { exists: true, ...totals };
}

async function scanFolderContents(folderPath: string, excludedPaths: ReadonlySet<string>): Promise<SystemDataTotals> {
  const totals = emptyTotals();
  let entries: Array<import("node:fs").Dirent>;
  try {
    entries = await fs.readdir(folderPath, { withFileTypes: true });
  } catch {
    return totals;
  }

  // Keep a small number of metadata reads in flight per root. Finish this
  // directory before descending so the bound holds even for deep trees.
  const children: string[] = [];
  let next = 0;
  async function scanEntries() {
    while (next < entries.length) {
      const entryPath = path.join(folderPath, entries[next++].name);
      if (excludedPaths.size && excludedPaths.has(pathKey(entryPath))) continue;
      let stat: import("node:fs").Stats;
      try {
        stat = await fs.lstat(entryPath);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) children.push(entryPath);
      if (!stat.isFile()) continue;
      totals.fileCount += 1;
      totals.totalBytes += stat.size;
      totals.lastModifiedAt = maxIso(totals.lastModifiedAt, stat.mtime.toISOString());
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, entries.length) }, scanEntries));
  for (const child of children) addTotals(totals, await scanFolderContents(child, excludedPaths));
  return totals;
}

async function isSafePathWithinRoot(targetPath: string, rootPath: string): Promise<boolean> {
  const root = path.resolve(rootPath);
  const target = path.resolve(targetPath);
  const relative = path.relative(root, target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return false;
  const segments = relative ? relative.split(path.sep).filter(Boolean) : [];
  let current = root;
  for (let index = -1; index < segments.length; index += 1) {
    if (index >= 0) current = path.join(current, segments[index]);
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) return false;
      if (index < segments.length - 1 && !stat.isDirectory()) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return true;
      return false;
    }
  }
  return true;
}

function resolveAgentStatus(paths: SystemDataPath[]): SystemAgentStatus {
  const hasCredentials = paths.some((item) => item.category === "credentials" && item.exists);
  if (hasCredentials) return "connected";
  const hasData = paths.some((item) => item.category === "logs" && item.exists);
  return hasData ? "detected" : "not_found";
}

function categoryTotals(paths: SystemDataPath[]): SystemDataCategory[] {
  return (Object.keys(CATEGORY_LABELS) as SystemDataCategoryId[]).map((id) => {
    const items = paths.filter((item) => item.category === id);
    return {
      id,
      label: CATEGORY_LABELS[id],
      fileCount: items.reduce((sum, item) => sum + item.fileCount, 0),
      totalBytes: items.reduce((sum, item) => sum + item.totalBytes, 0),
    };
  });
}

function sumPaths(paths: SystemDataPath[]): SystemDataTotals {
  return paths.reduce((totals, item) => addTotals(totals, item), emptyTotals());
}

function addTotals<T extends SystemDataTotals>(target: T, source: SystemDataTotals): T {
  target.fileCount += source.fileCount;
  target.totalBytes += source.totalBytes;
  target.lastModifiedAt = maxIso(target.lastModifiedAt, source.lastModifiedAt);
  return target;
}

function emptyTotals(): SystemDataTotals {
  return { fileCount: 0, totalBytes: 0, lastModifiedAt: null };
}

function maxIso(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return a >= b ? a : b;
}

function normalizeDurationMs(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function openTarget(targetPath: string, kind: SystemPathKind): string {
  return path.resolve(kind === "folder" ? targetPath : path.dirname(targetPath));
}

function allReportPaths(report: SystemDataReport): SystemDataPath[] {
  return [...report.agents.flatMap((agent) => agent.paths), ...report.app.paths];
}

function uniquePaths(paths: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of paths) {
    const resolved = path.resolve(item);
    const key = pathKey(resolved);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(resolved);
  }
  return result;
}

function pathKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function markActiveAgentPaths(agentId: string, paths: SystemDataPath[]): SystemDataPath[] {
  const next = paths.map((item) => ({ ...item, active: false }));
  if (agentId === "claude") {
    const credential = next.find((item) => item.category === "credentials" && item.exists);
    if (credential) credential.active = true;
    return next;
  }
  if (agentId === "codex") {
    const credential = next.find((item) => item.category === "credentials");
    if (credential) credential.active = true;
    return next;
  }
  return next;
}

function parseConfiguredPathList(value: string | undefined, homeDir: string): string[] {
  if (!value?.trim()) return [];
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      const expanded = item.replace(/^~(?=$|[\\/])/, homeDir);
      if (process.platform === "win32" && /^\\\\/.test(expanded)) return path.win32.normalize(expanded);
      return path.resolve(expanded);
    });
}

function buildRootSources(
  envRoots: string[],
  settingsRoots: string[],
  wslRoots: string[],
  defaultRoots: string[],
): Map<string, SystemPathSource> {
  const sources = new Map<string, SystemPathSource>();
  for (const root of defaultRoots) sources.set(pathKey(root), "default");
  for (const root of wslRoots) sources.set(pathKey(root), "wsl");
  for (const root of settingsRoots) sources.set(pathKey(root), "settings");
  for (const root of envRoots) sources.set(pathKey(root), "env");
  return sources;
}

function sourceForRoot(root: string, sources: Map<string, SystemPathSource>): SystemPathSource {
  return sources.get(pathKey(root)) ?? "default";
}

function formatPathList(paths: string[] | undefined): string {
  if (!paths || paths.length === 0) return "[]";
  return `[${paths.join(", ")}]`;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

function formatSuggestionFlags(item: CodexHomeSuggestion | ClaudeRootSuggestion): string {
  if ("hasAuth" in item) {
    return `auth=${item.hasAuth ? "yes" : "no"} sessions=${item.hasSessions ? "yes" : "no"}`;
  }
  return `credentials=${item.hasCredentials ? "yes" : "no"} projects=${item.hasProjects ? "yes" : "no"}`;
}
