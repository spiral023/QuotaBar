// Exercise the exact public URLs, including their redirects and normal CDN cache keys.
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import { join } from 'node:path';

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const directory = process.argv[2] ?? 'package-output';

async function sha256(stream) {
  const hash = createHash('sha256');
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

for (const [link, suffix] of Object.entries({
  installer: 'setup.exe',
  portable: 'portable.exe',
  zip: 'win.zip',
})) {
  const file = `QuotaBar-${version}-${suffix}`;
  const url = `https://quotabar-${link}.sp23.online`;
  try {
    const expected = await sha256(createReadStream(join(directory, file)));
    const response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
    const cache = response.headers.get('cf-cache-status');
    const policy = response.headers.get('cache-control') ?? '';
    if (response.status !== 200 || !/\bno-store\b/i.test(policy) || cache === 'HIT') {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}, CF-Cache-Status ${cache}, Cache-Control ${policy || 'missing'}`);
    }
    if (await sha256(response.body) !== expected) {
      throw new Error(`SHA-256 differs from ${file}`);
    }
    console.log(`${url} matches ${file} (SHA-256, no-store)`);
  } catch (error) {
    console.error(`${url} failed verification: ${error.message}`);
    process.exitCode = 1;
  }
}
