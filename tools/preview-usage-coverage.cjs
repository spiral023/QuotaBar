// Run after npm run build. This command has no write or repair mode.
const {
  getPortableUsageDir, getHistoricalPricingPath, getCodexSessionsDirs, getClaudeProjectsDirs,
} = require("../dist/config/paths");
const { reviewUsage } = require("../dist/portable/usageReview");

if (process.argv.length !== 2) {
  console.error("Usage: node tools/preview-usage-coverage.cjs");
  process.exitCode = 1;
} else {
  const local = { env: {} };
  reviewUsage({
    usageDir: getPortableUsageDir(),
    priceHistory: getHistoricalPricingPath(),
    claudeProjectsDirs: getClaudeProjectsDirs(local),
    codexSessionsDirs: getCodexSessionsDirs(local),
  }, ({ completed, total }) => {
    if (completed % 500 === 0 || completed === total) console.error(`Reviewed ${completed}/${total} source files`);
  }).then(summary => console.log(JSON.stringify(summary, null, 2))).catch(() => {
    console.error("Review unavailable. Check for pending writes or unreadable history and retry when idle.");
    process.exitCode = 1;
  });
}
