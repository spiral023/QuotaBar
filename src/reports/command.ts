import { getPortableUsageDir } from "../config/paths";
import { dailySummary } from "../portable/dailyRollups";
import { validIpcArguments } from "../shared/ipcContract";
import { readStatus } from "../usage/localStatus";
import { exportQuery, serializeReport, type ExportRequest } from "./exportReport";
import { ProjectCatalog } from "./projectCatalog";
import { readUsageWithoutRecovery, summarizeUsage } from "./readOnlyUsage";
import { rendererReportMapper } from "./rendererReport";
import { generateUsageReport, usesDailyRollups } from "./reportService";

const help = [
  "QuotaBar --report [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--timezone Europe/Vienna]",
  "  [--provider all|claude|codex] [--group hourly|daily|weekly|monthly|projects|sessions]",
  "  [--format json|csv] [--no-cost]",
  "QuotaBar --status [--provider all|claude|codex]",
  "Read-only. Project and session names are anonymous. Dates are inclusive. Hourly output covers up to 168 buckets.",
].join("\n") + "\n";
const usageError = "Invalid report options. Use --report --help.";

export function hasReadOnlyCommand(args: readonly string[]) {
  return args.some(arg => /^--(?:report|status)(?:=|$)/i.test(arg));
}

function parse(args: readonly string[]): ExportRequest {
  const [command] = args;
  if (command !== "--report" && command !== "--status") throw new Error(usageError);
  const flags = new Map<string, string>();
  for (let i = 1; i < args.length; i++) {
    const flag = args[i];
    if (flags.has(flag) || (command === "--status" && flag !== "--provider")) throw new Error(usageError);
    if (flag === "--no-cost") { flags.set(flag, "true"); continue; }
    if (!["--since", "--until", "--timezone", "--provider", "--group", "--format"].includes(flag)) throw new Error(usageError);
    const value = args[++i];
    if (!value || value.startsWith("--")) throw new Error(usageError);
    flags.set(flag, value);
  }
  const group = flags.get("--group") ?? "daily";
  const periods = group !== "projects" && group !== "sessions";
  const query = {
    format: flags.get("--format") ?? "json", provider: flags.get("--provider") ?? "all",
    since: flags.get("--since"), until: flags.get("--until"),
    type: periods ? group : "daily", view: periods ? "periods" : group,
    timezone: flags.get("--timezone") ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    noCost: flags.has("--no-cost"),
  };
  if (group === "periods" || !validIpcArguments("reports:export", [query])) throw new Error(usageError);
  return query as ExportRequest;
}

export async function runReadOnlyCommand(args: readonly string[], paths: { usageDir?: string; snapshotPath?: string } = {}) {
  if (args.length === 2 && (args[0] === "--report" || args[0] === "--status") && args[1] === "--help") return help;
  const query = parse(args);
  if (args[0] === "--status") return JSON.stringify(await readStatus(paths.snapshotPath, query.provider)) + "\n";
  try {
    const request = { ...exportQuery(query), source: "portable" as const };
    const root = paths.usageDir ?? getPortableUsageDir();
    const usageEvents = usesDailyRollups(request)
      ? (await summarizeUsage(root, query, () => dailySummary(query.timezone))).map(row => row.reportEvent)
      : await readUsageWithoutRecovery(root, query.since, query.until);
    const report = await generateUsageReport(request, { usageEvents });
    const catalog = new ProjectCatalog();
    const anonymous = rendererReportMapper(true, (name, id) => catalog.label(name, true, id));
    return serializeReport(anonymous(report), query);
  } catch {
    throw new Error("Usage history is unavailable or changed during the read. Try again after the refresh.");
  }
}

export async function writeReadOnlyCommand(args: readonly string[]): Promise<number> {
  try {
    const output = await runReadOnlyCommand(args);
    await new Promise<void>((resolve, reject) => process.stdout.write(output, error => error ? reject(error) : resolve()));
    return 0;
  } catch (error) {
    const invalid = error instanceof Error && error.message === usageError;
    process.stderr.write((invalid ? usageError : "Usage history is unavailable. Try again after the refresh.") + "\n");
    return invalid ? 2 : 1;
  }
}

if (require.main === module) {
  void writeReadOnlyCommand(process.argv.slice(2)).then(code => { process.exitCode = code; });
}
