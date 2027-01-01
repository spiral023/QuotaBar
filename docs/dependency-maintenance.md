# Dependency maintenance

Renovate opens grouped dependency PRs on Monday mornings (Europe/Vienna). Compatible updates and monthly lockfile maintenance merge only after successful PR checks. Major versions and pre-1.0 minor versions require dashboard approval. Node stays on the validated Node 22 line; npm is declared in package.json and installed explicitly by CI and release builds.

Public GitHub-hosted runners run the Windows tests, lint, TypeScript build and installer build without publishing. A separate weekly/PR audit checks the committed lockfile, including development dependencies and production-only dependencies; high/critical findings or registry/parse failures block merging.

The tag-triggered release remains separate. Dependency PRs do not create release tags, publish GitHub releases or upload via SFTP. Keep video experiments outside Renovate. Provider credentials and local user data do not belong in CI.

Run npm ci, npm run verify, npm run test:electron and npm run package to verify an update. Review Electron major upgrades and provider/auth changes explicitly. See TESTING.md for renderer verification when renderer code changes.

The application now uses Electron 45. Its root postinstall downloads the runtime
once before parallel tests can import Electron, avoiding concurrent extraction. The preload is bundled by esbuild because
sandboxed preloads cannot load local CommonJS modules. `build-assets.mjs` also
refreshes the checked-in Chart.js vendor copy from the locked npm package.
`dev:watch` rebuilds before restarting Electron, including the preload bundle.

Portable archives are read and written only with `yauzl`/`yazl` (streaming, bounded).
`adm-zip` is a development dependency: tests use it to inspect exported archives.
It is not shipped in `app.asar`; keep it out of `dependencies`.

The build-only plist 3 override pins 5.0.1 for GHSA-rwwr-mcmf-whxp.
Remove it when the Electron packaging tools request patched versions directly.
Verify CommonJS loading, XML round trips and Windows packaging on the pinned Node runtime.

The tar override pins requests for v7 from app-builder-lib and node-gyp to
8.2.3. This covers both the [POSIX extraction issue](https://github.com/advisories/GHSA-4fq2-59rh-c7cw)
and the [Windows packing issue](https://github.com/advisories/GHSA-q375-c72j-q2hj).
Lockfile maintenance alone cannot update this exact pin. Remove it when both
parents select patched versions on their own. Retest Windows packaging whenever
this changes.

The minimatch override redirects requests for versions 7–10 to ^11.0.31.
Check the resolved 11.x copies too, including direct requests from build tools
outside that override. Keep the [pattern compilation fix](https://github.com/advisories/GHSA-p9q2-3w37-w9wr)
and the [cache fixes](https://github.com/advisories/GHSA-69rp-mmxg-f33g)
in both minimatch and @isaacs/nonrecursive-glob-match. Legacy 3.x/5.x consumers
are not overridden. Remove the override when all affected parents adopt patched
releases. Verify lint, tests and Windows packaging when changing it.

The semver 7 override selects 7.8.6 or newer within v7 to address
[GHSA-rfgr-cjwv-66j6](https://github.com/advisories/GHSA-rfgr-cjwv-66j6).
Both electron-updater 6.8.11 and app-builder-lib 26.18.0 request the older
7.7.x line. Remove the override once both resolve patched versions unaided.
Keep the patched v5 and v6 consumers on their own major versions.

The glob 7 override routes the two build-only users through
[`tools/glob-compat`](../tools/glob-compat/index.cjs). Its `glob-modern` alias
uses glob 15.0.20 or newer within v15 to cover the
[child match](https://github.com/advisories/GHSA-ph72-6qx5-m2gq) and
[literal prefix](https://github.com/advisories/GHSA-w4g8-mp59-hhc3) fixes.
ASAR 3 promisifies a callback and rimraf 2 expects a callable export, so a
direct major override breaks those APIs. Once both callers move off glob 7,
remove the override, the local dev dependency, the adapter and its legacy
API test. Check `npm ls glob glob-modern minimatch @isaacs/nonrecursive-glob-match tar semver`,
both audits, archive creation,
Windows packaging and the installed update path when changing these overrides.

Build and strict application/test typechecking use the native TypeScript 7.1.2
compiler, installed under the `@typescript/native` npm alias. ESLint requires the
classic compiler API, which TypeScript 7 does not yet provide. Its supported
TypeScript 6.0.2 compatibility package remains installed under `typescript`,
following the [official side-by-side migration guidance](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0-rc/).
Scripts call the native compiler explicitly; do not replace this setup with
`--force`, `--legacy-peer-deps` or an unsupported parser peer dependency.
Production uses NodeNext module resolution; Vitest's transformed tests use
Preserve/Bundler resolution. Strict checking remains enabled for both.

Vitest 5.1.0 runs the full suite with its default mock clearing behavior. Keep
`vitest.config.mts` as an ES module and verify tests against the declared Node 22
runtime. The seven subprocess fixture suites are deliberately excluded from
the ordinary test run and execute through their owning integration tests.

Tag releases run typecheck, lint, unit tests and a production dependency audit
before building or publishing. Windows CI additionally runs the isolated Electron
smoke test and uploads its screenshots. None of these jobs installs updates or
contacts provider quota APIs.

`npm run test:update` builds two local NSIS versions and tests the production
updater inside Windows Sandbox. It requires the Windows Sandbox feature.
The generated generic feed uses guest loopback only; public publishing is
disabled. It tests checksum rejection, retry/download, the real System install
button, automatic installation/relaunch, retained settings/usage and a final
no-newer-update check. This does not validate GitHub/CDN availability, code
signing or SmartScreen reputation. See TESTING.md for artifacts and boundaries.

### Maintenance changes — 2026-11-15

GitHub Actions are pinned to verified commit revisions, with version comments
for Renovate. Windows CI builds once, then runs the isolated Electron driver
and electron-builder against that build. Local test:electron and package
commands still build first. Coverage uses the matching Vitest 5.1 V8 provider;
reports cover authentication, portable data, updater state and activity metrics.
Coverage is initially diagnostic, without an arbitrary global percentage gate.

Strict typechecking also checks the renderer IPC helper and analytics request
cache using JSDoc and tsconfig.renderer.json. The native/classic compiler split
and the validated Node/npm versions remain in place.
