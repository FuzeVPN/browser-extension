# Building and validating FuzeVPN 1.1.7

These instructions are the English reconstruction guide for the source archive. Run every command from the extracted repository root.

## Dependencies

Use a supported Node.js version: `^22.13.0` or `>=24`. The qualified native Chromium toolchain uses Node.js **24.16.0**. Install dependencies from the single lockfile:

```text
npm ci
```

Install Git for the validation suites, which create synthetic repositories to test
publication safety. Building the extension alone does not require Git.

Normal builds use the checked-in assets unchanged. They do not download graphics, authenticate against production, or regenerate icons.

## Build

```text
npm run build
```

This constructs `dist/chrome`, `dist/edge` and `dist/firefox` successively. Individual builds are available:

```text
npm run build:chrome
npm run build:edge
npm run build:firefox
```

The common manifest and target overlays under `manifests/` are combined with the version in `package.json`. The `@platform` alias resolves at compilation. Browser minimum versions, permissions, background models and identities are target-specific; executable resources are shared between Chrome and Edge.

Icon regeneration is an intentional asset update, separate from reconstruction:

```text
npm run generate:icons
```

## Static and unit validation

```text
npm run validate
node scripts/validate-tests.mjs
node scripts/verify-dist.mjs
```

`validate` runs formatting, TypeScript, ESLint, unit tests, build, distribution audits and Firefox validation through Mozilla's `addons-linter` 10.13.0. This is the validator used by `web-ext` and addons.mozilla.org; the project invokes it directly without the Android tooling dependency. The evidence-producing unit runner additionally rejects out-of-project writes and reports failure if inputs change while tests execute. Tests use synthetic accounts and dependencies.

The separate `node scripts/verify-dist.mjs` command reconstructs executable outputs in memory and compares every file with `dist/<target>`. It rejects stale files, unexpected files, changed sources and symbolic links. `npm run validate` builds the distributions and audits trusted manifest profiles, seventy locale catalogs, remote execution restrictions and Chrome/Edge parity; it does not run this independent reconstruction. Packaging runs the complete distribution comparison before creating archives.

### Checks for a pull request

Run these checks in a Git checkout with the intended files staged. The publication audit examines the public files, the index and Git history. The inventory check compares the list of source paths with the index. The dependency check needs an online npm registry and includes development dependencies even when npm is configured for production.

```text
npm run audit:publication
node scripts/release-inputs.mjs --check
npm run audit:dependencies
node scripts/validate-browser.mjs --verify-only
```

The last command expects all three builds to exist. It prints a source hash and a distribution hash for each target without launching a browser. Changes to the documentation can change the source ZIP without changing those hashes. Compare the ZIP with its own SHA-256 file.

## Native browser validation

Native tests require existing browser/tool executables. Chromium runners do not install or download their toolchain. Exact qualified versions are recorded in `scripts/browser-toolchain.json` and `scripts/browser-toolchain-edge.json`; a mismatch stops validation before executing suites. Windows updates the installed Edge by itself, so the Edge browser version is a minimum: a newer Edge is accepted and the evidence records the exact version used.

```text
node scripts/validate-browser.mjs chrome
node scripts/validate-browser.mjs edge
node scripts/validate-browser.mjs firefox
```

Omitting the target runs the browsers successively. Do not run native suites in parallel: local TLS fixtures and proxy ports may overlap. Chrome/Edge support targeted suites, for example:

```text
node scripts/validate-browser.mjs chrome --preflight
node scripts/validate-browser.mjs chrome web-auth-integration
```

`PLAYWRIGHT_MODULE_PATH`, `CHROMIUM_EXECUTABLE`, `EDGE_EXECUTABLE`, `FIREFOX_EXECUTABLE`, `GECKODRIVER_EXECUTABLE` and `PYTHON_EXECUTABLE` select existing tools. Firefox qualification requires Windows, Firefox 160.0.1 and geckodriver 0.37.1 installed in advance. Firefox 140 remains the extension's minimum supported desktop version. See [docs/TESTING.md](docs/TESTING.md) for all prerequisites. Temporary profiles and caches are confined to this repository. Never supply a personal browser profile.

Before launching each browser the runner reconstructs its distribution in memory and rejects any mismatch. `node scripts/validate-browser.mjs --verify-only` performs these checks on all targets without requiring the native toolchain. The standard CI workflow runs these checks and produces candidate packages.

Before publication, run `node scripts/validate-browser.mjs --qualify` from a clean Git checkout of the candidate commit after building. The command runs all three native suites in order and rechecks the commit, sources and distribution hashes. Only a complete successful run produces `audit/local/qualification/<run>/qualification.json`. Match its commit to the CI artifact and retain the evidence privately. A change to the commit or packaged files requires a new qualification.

For Firefox, the report lists the web authentication, consent, proxy conflict and full runtime groups. Qualification requires one matching report per group and checks the eight restoration scenarios in the full group. A partial run cannot qualify a release. For a merged pull request, use the artifact built on the resulting `main` commit.

The native fixtures use synthetic accounts, intercepted API requests and local HTTPS services. They do not qualify production Google login, published store installations, minimum-version compatibility, or the absence of every possible DNS/WebRTC leak. Native results and input hashes are generated under ignored `audit/local/` and must not be committed.

## Packaging

The source filenames approved for packaging are listed in `scripts/release-inputs.json`. Both package commands check this list even in an extracted source archive without Git. Ordinary development builds can use new work in progress. When adding, renaming or deleting public inputs in a checkout, stage the intended files, run `node scripts/release-inputs.mjs --write`, review the diff and include the inventory in the same commit. CI runs `node scripts/release-inputs.mjs --check` against the Git index.

After validation:

```text
npm run package
```

Outputs under ignored `releases/`:

```text
fuzevpn-chrome-v1.1.7.zip
fuzevpn-edge-v1.1.7.zip
fuzevpn-edge-v1.1.7-store.zip
fuzevpn-firefox-v1.1.7.zip
fuzevpn-extensions-v1.1.7-sources.zip
```

This command creates all five archives. The Edge store ZIP is the Edge ZIP without the manifest `key`, which Edge Add-ons rejects; that key only pins the identity of unpacked installs. The source packager can also be invoked independently with `node scripts/package-source.mjs`. Every archive has a matching `.sha256` file. Packaging verifies the complete distribution and ZIP inventories and never overwrites an existing version. An identical release is preserved byte for byte; a different or incomplete release requires a new version. Sources, audits, private files and publication metadata are excluded from installable ZIPs. The source ZIP contains the checked-in assets, lockfile, build tools, tests, notices and reconstruction instructions, without generated distributions or private data.

The packager checks all selected distributions, archives and checksums before adding any file to `releases/`. Source and installable packaging share an exclusive SQLite transaction on a dedicated file under `node_modules/.cache/package/`. A concurrent command fails while the transaction is active. The operating system releases the lock on exit, including after an interruption. Leave the cache file in place. Node 22.13 may print an experimental warning for its built-in SQLite module.

Run `npm run verify:sources` to extract the source ZIP into a local audit directory, install from its lockfile, rebuild all three targets and compare every file with the distributions. This verifies an independently extracted source archive. Store signing can change the outer store package; compare reconstructed extension contents.

No build, audit or packaging command publishes to a store, a remote Git repository, the FuzeVPN client or its API.
