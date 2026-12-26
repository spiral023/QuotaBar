// Run after npm run build. No apply mode, lock, recovery, journal or report file.
const { getPortableUsageDir, getCodexSessionsDirs } = require("../dist/config/paths");
const { previewDuplicates } = require("../dist/portable/duplicatePreview");

if (process.argv.length !== 2) {
  console.error("Usage: node tools/preview-usage-duplicates.cjs");
  process.exitCode = 1;
} else {
  previewDuplicates(getPortableUsageDir(), getCodexSessionsDirs({ env: {} }))
    .then(summary => console.log(JSON.stringify(summary, null, 2)))
    .catch(() => {
      console.error("Preview unavailable. Check for unreadable files, changes or pending writes and retry when idle.");
      process.exitCode = 1;
    });
}
