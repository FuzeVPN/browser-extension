# Building and validating FuzeVPN

These instructions are the English reconstruction guide for the source archive. Run every command from the extracted repository root.

To reproduce the published 1.1.18 packages, use the source archive from that
release or check out `v1.1.18`. Development builds can have the same manifest
version while their inputs differ. Assign a new version before publishing
changed inputs.

## Dependencies

Use a supported Node.js version: `^22.13.0` or `>=24`. The qualified native Chromium toolchain uses Node.js **24.16.0**. Install dependencies from the single lockfile:

```text
npm ci
```

Install Git for the validation suites, which create synthetic repositories to test
publication safety. Building the extension alone does not require Git.

Normal builds use the checked-in assets unchanged. They do not download graphics, authenticate against production, or regenerate icons.

The override for Cheerio 1.2.0 selects encoding-sniffer 1.0.2 to replace the deprecated
whatwg-encoding dependency. Remove it once Cheerio selects a compatible decoder
without that dependency. Mozilla's validator still requires the legacy ESLint 9
rule API. The project lint step uses ESLint 10 separately.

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
node scripts/verify-dist.mjs
```

`validate` runs formatting, TypeScript, ESLint, unit tests, build, distribution audits and Firefox validation through Mozilla's `addons-linter` 10.18.0. Run `npm run lint:firefox` to repeat just the [desktop validation](docs/TESTING.md#firefox-desktop-validation) on the current build. The evidence-producing unit runner additionally rejects out-of-project writes and reports failure if inputs change while tests execute. Tests use synthetic accounts and dependencies.

The lockfile pins `parse5` 8.1.1 and `domutils` 4.1.2 under Cheerio 1.2.0. Use the project command for Firefox validation. The standalone linter CLI lacks the [compatibility code](scripts/firefox-validator.mjs) that supplies the DOM predicates required by Cheerio's selectors. The code restores the original module exports immediately after loading Cheerio. It runs only in the build tools. When Cheerio adopts both major versions, revisit the overrides and remove the compatibility code after the parser tests and Firefox validation pass.

The unit step runs `npm run validate:tests` once without filters. A missing, skipped,
failed or duplicate acceptance scenario fails validation. CI saves the resulting
`audit/local/unit-tests/*-all/run.json` in a separate artifact.

The separate `node scripts/verify-dist.mjs` command reconstructs executable outputs in memory and compares every file with `dist/<target>`. It rejects stale files, unexpected files, changed sources and symbolic links. `npm run validate` builds the distributions and audits trusted manifest profiles, seventy locale catalogs, remote execution restrictions and Chrome/Edge parity; it does not run this independent reconstruction. Packaging runs the complete distribution comparison before creating archives.

### Checks for a pull request

Run these checks in a Git checkout with the intended files staged. The publication audit examines the public files, the index and Git history, including commit and annotated tag messages. The inventory check compares the list of source paths with the index. The dependency check needs an online npm registry and includes development dependencies even when npm is configured for production.

```text
npm run audit:publication
node scripts/release-inputs.mjs --check
npm run audit:dependencies
node scripts/validate-browser.mjs --verify-only
```

The last command expects all three builds to exist. It prints a source hash and a distribution hash for each target without launching a browser. Changes to the documentation can change the source ZIP without changing those hashes. After packaging, run `npm run verify:sources` to check the ZIP's SHA-256 file and compare every entry, including the guides, with the candidate checkout.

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

`PLAYWRIGHT_MODULE_PATH`, `CHROMIUM_EXECUTABLE`, `EDGE_EXECUTABLE`, `FIREFOX_EXECUTABLE`, `GECKODRIVER_EXECUTABLE` and `PYTHON_EXECUTABLE` select existing tools. `PYTHON_EXECUTABLE` has no default, and `PLAYWRIGHT_MODULE_PATH` is required unless Playwright is installed in the project. A missing tool stops the run with the variable to set. Firefox qualification requires Windows, Firefox 160.0.1 and geckodriver 0.37.1 installed in advance. Firefox 140 remains the extension's minimum supported desktop version. See [docs/TESTING.md](docs/TESTING.md) for all prerequisites. Temporary profiles and caches are confined to this repository. Never supply a personal browser profile.

Before launching each browser the runner reconstructs its distribution in memory and rejects any mismatch. `node scripts/validate-browser.mjs --verify-only` performs these checks on all targets without requiring the native toolchain. The standard CI workflow runs these checks and produces candidate packages. It audits the development dependencies in a separate job, whose failure does not prevent the packages.

The `native.yml` workflow installs the exact toolchain and runs the native suites on demand and every Monday. Python, its packages, Firefox and geckodriver are checked against SHA-256 values written in the file: change them there with any pin. Playwright and its Chromium are pinned by version only. Its result is an early warning, never a qualification.

Before publication, review the [stability register](scripts/stability.json) and
the full unit report. Check that `run.json` shows `success: true`, that the
`filters` array is empty and that `acceptance.failures` is empty. Qualification
refuses unresolved P1 and P2 findings.

Run `node scripts/validate-browser.mjs --qualify` from a clean Git checkout of the
candidate commit after building. The command runs all three native suites in
order and rechecks the commit, sources and distribution hashes. Only a complete
successful run produces `audit/local/qualification/<run>/qualification.json`.
Match its commit to the CI artifact and retain the evidence privately. A change
to the commit or packaged files requires a new qualification.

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
fuzevpn-chrome-v1.1.18.zip
fuzevpn-edge-v1.1.18.zip
fuzevpn-edge-v1.1.18-store.zip
fuzevpn-firefox-v1.1.18.zip
fuzevpn-extensions-v1.1.18-sources.zip
```

This command creates all five archives. The Edge store ZIP omits the manifest `key`
used to pin the identity of unpacked installs. The source packager can also run
independently with `node scripts/package-source.mjs`. Every ZIP has a matching
`.sha256` file. Packaging verifies the full distribution and archive inventories.
An identical release is preserved byte for byte. Changed inputs require a new version.
The source ZIP contains the checked-in assets, lockfile, build tools, tests,
notices and reconstruction instructions. Installable ZIPs exclude those development
files and all local audit output.

To package a single target in a fresh checkout, run `npm run build:chrome` and
`node scripts/package.mjs chrome`, or substitute `edge` in both commands.
The packager builds a missing Chromium peer in memory for the parity comparison.
A peer already on disk is compared as it stands. Distributions are still required
for any targets with existing archives at the same version.

Before adding any file to `releases/`, both package commands check the requested outputs and every existing ZIP and checksum for the same version. This includes the Edge store variant and the source archive, even when adding only one browser. A mismatch or missing checksum stops the whole operation. Only the requested archives are added.

If packaging stopped between writing a ZIP and its checksum, keep the same
sources and build all three targets. Run `npm run package -- --recover`.
This verifies the whole version before completing the batch. A missing checksum
can be recovered only if rebuilding the archive produces exactly the existing ZIP
bytes. The original ZIP is preserved. An orphaned checksum, changed ZIP or
conflicting checksum still stops the operation.

Source and installable packaging share an exclusive SQLite transaction on a dedicated file under `node_modules/.cache/package/`. A concurrent command fails while the transaction is active. The operating system releases the lock on exit, including after an interruption. Leave the cache file in place. Node 22.13 may print an experimental warning for its built-in SQLite module.

Run `npm run verify:sources` to compare the source archive with the checkout before and after reconstruction. The command extracts the ZIP into a local audit directory and runs `npm ci --include=dev` there. It checks every direct development dependency against the lockfile and verifies that Vite, Vitest and Prettier resolve inside the extraction. It then rebuilds all three targets and compares every file with the distributions. Store signing can change the outer store package, so compare reconstructed extension contents.

No build, audit or packaging command publishes to a store, a remote Git repository, the FuzeVPN client or its API.
