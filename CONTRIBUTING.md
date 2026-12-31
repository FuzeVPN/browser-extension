# Contributing

This repository contains one shared extension for Chrome, Edge and Firefox.
Contributions are licensed under MPL-2.0. Preserve the existing SPDX notices and
the licenses and attribution of third-party assets.

## Development

Use Node.js 24 and install from the lockfile with `npm ci`. Read
[BUILDING.md](BUILDING.md) and [the architecture](docs/ARCHITECTURE.md).

- Keep account, session and interface behavior in `src/core` and `src/ui`.
- Place direct `chrome.*` or `browser.*` calls in the platform adapters. Firefox
  must retain its route guard, proxy authentication checks and native consent.
- Keep all seventy locale catalogs complete. Verify French and RTL views for UI
  changes.
- Preserve the public API contracts, stable extension identities and storage keys.
- Keep production functions within 20 cyclomatic complexity points and 100 lines
  of code, including callbacks. Check the [controller and module boundaries](docs/TESTING.md#controller-and-module-boundaries)
  when moving code or adding dependencies.
- Use synthetic accounts and isolated profiles for tests. Never commit tokens,
  signing keys, personal diagnostics, browser profiles or production account data.

## Pull requests

Describe the problem, the resulting behavior and the checks you ran. Add focused
regressions for behavioral or security changes. Keep generated distributions and
ZIPs out of the pull request.

Before submitting:

```sh
npm run validate
npm run audit:publication
node scripts/release-inputs.mjs --check
npm run audit:dependencies
node scripts/validate-browser.mjs --verify-only
```

Stage any new source paths before checking the inventory. For additions, renames
or removals, run `node scripts/release-inputs.mjs --write`, review the diff and
stage `scripts/release-inputs.json` with the change. Editing existing files
leaves the list of paths unchanged. The dependency audit requires online npm
access. The last command checks the three distributions built by `validate`.

The unfiltered `validate:tests` run included in `validate` records the inputs and checks each named
scenario in the [stability register](scripts/stability.json) for exactly one
passing result. Keep the existing scenario names when adding regression tests.
Put a new test in the file of the module it covers, and name it after the behavior
it protects, not after the audit which found the defect.
When changing a contract, update its assertions and explain the change in the
pull request. Follow the [release checks](docs/TESTING.md#release-blockers)
before qualifying a candidate.

Run the relevant native browser suites for changes to routing, authentication,
permissions or platform adapters. The native runners require the tools described
in BUILDING.md and never use a personal browser profile.

Before publication, qualify a clean, built checkout with
`node scripts/validate-browser.mjs --qualify`. Match the resulting commit and
distribution hashes to the candidate. Keep the report outside the Git history.
See BUILDING.md for the release inventory update procedure.

Packaging creates immutable versioned archives. A documentation update does not
replace an existing source ZIP; package a new version when delivering changed
sources.

## Security reports

Follow [SECURITY.md](SECURITY.md). Do not post exploit details or credentials in
public issues.
