// ASAR 3 promisifies glob.glob. Rimraf 2 calls glob directly and uses sync and hasMagic.
const { callbackify } = require('node:util');
const modern = require('glob-modern');

// Glob 7 treats Windows path separators as separators, including in absolute patterns.
const options = (opts) => ({ windowsPathsNoEscape: true, ...opts });
const glob = callbackify((pattern, opts) => modern.glob(pattern, options(opts)));
glob.glob = glob;
glob.sync = (pattern, opts) => modern.globSync(pattern, options(opts));
// Rimraf 2 checks hasMagic before expanding brace patterns such as {a,b}.tmp.
glob.hasMagic = (pattern, opts) => modern.hasMagic(pattern, { magicalBraces: true, ...options(opts) });
module.exports = glob;
