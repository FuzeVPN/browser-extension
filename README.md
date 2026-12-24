# FuzeVPN browser extensions

Shared sources for desktop **Chrome, Microsoft Edge and Firefox**, licensed under **MPL-2.0**. Current extension version: **1.1.13**.

Repository: [FuzeVPN/browser-extension](https://github.com/FuzeVPN/browser-extension).

The extension configures an authenticated HTTPS proxy for browser traffic. It includes connection recovery, site exclusions, WebRTC protection, account and device management, and diagnostics with explicit consent. It does not protect other applications on the operating system.

Authentication opens the FuzeVPN client at **https://app.fuzevpn.com/extension/connect**. Google and email authentication remain on that client. The extension receives a one-use authorization code and exchanges it using PKCE; Google credentials do not enter the extension.

| Target  | Minimum desktop version                                                   | Stable identity                    |
| ------- | ------------------------------------------------------------------------- | ---------------------------------- |
| Chrome  | 116                                                                       | `jpapficcimnolfmdjbcfpdpfjljjaofb` |
| Edge    | Chromium API baseline 116; validate the installed Edge version separately | `mghdgfihlgpgnmpnacedchgbkgmbkchn` |
| Firefox | 140                                                                       | `fuzevpn-firefox@vpn1euro.com`     |

Chrome and Edge use the same compiled files except `manifest.json`. Their public manifest keys are distinct. Firefox retains its native background, proxy, authentication and Mozilla consent integration.

See the [French installation guide](docs/INSTALLATION.fr.md) for browser setup, [BUILDING.md](BUILDING.md) for reconstruction, [testing](docs/TESTING.md) for native browser checks, and [architecture](docs/ARCHITECTURE.md) for the shared sources and browser adapters.

## What changed in 1.1.13

- **Protection status.** If the browser withdraws site access, or another extension takes the proxy or WebRTC setting, the popup names the cause. FuzeVPN reconnects by itself once site access returns. The popup no longer shows "Protected" while browsing is cut off.
- **Kill switch.** With the kill switch off, a connection which fails or ends gives ordinary browsing back. Disconnect also completes when the browser refuses to save an excluded site.
- **Recovery.** A short network loss, sleep, a corrected clock or slow storage no longer holds the connection back for minutes. While the browser or the computer starts, the extension waits for a slow disk instead of refusing the first connection or blocking every page for half a minute. Repeated attempts are limited, and a wait set by the server still applies.
- **Choices.** A location, a setting or a disconnect chosen while another change is in progress is kept. A refused change says so.
- **Diagnostics.** A double click deletes only one report. A report queued under a wrong date is deleted one day after the clock is corrected.
- **Accessibility and languages.** The keyboard focus stays on a usable control in the diagnostics page. Screen readers hear a wait when it starts and when it ends. Unclear messages were rewritten in all seventy languages.

If the computer clock becomes wrong by several hours, the service can refuse to renew the session. FuzeVPN then stops the protection and asks you to check the date and time.

## What changed in 1.1.12

- **Diagnostic deletion.** A deleted report stays deleted after a restart, even if the first attempt to clear its draft failed. If the browser still cannot save the change, the receipt remains visible so you can retry. A saved replacement keeps its slot when the draft store is full.

## What changed in 1.1.11

- **Firefox validation.** The device quota check compares the French notice with the visible button, then verifies that freeing a slot restores the pending connection.

## What changed in 1.1.10

- **Diagnostic recovery.** If the browser rejects a batch, FuzeVPN tries to save just the missing drafts in a separate session entry before returning. A restarted background worker restores them. If both writes fail, export any report marked temporary while it is still available.

## What changed in 1.1.9

- **Diagnostics.** A report that could only be kept in memory is marked temporary. Export it while it is available. The page distinguishes a full draft store from an upload queue, offers a retry when it cannot read a report and shows when an upload will be attempted again.
- **Locations.** Search accepts the full displayed name of a server, including its number. A missing catalogue no longer offers removal of unidentified favourites while it loads or after a failed read. The focused star stays in view after sorting.
- **Account and accessibility.** Missing subscription data has a separate status. The selected location filter has a visible marker in forced colours. Automatic language selection respects an explicit Chinese script preference.

## What changed in 1.1.8

- **Signing out.** Signing out from Settings stops the VPN locally even if an account refresh is in progress. Restarting the background service keeps the VPN off. Choosing Disconnect alone keeps the account signed in.
- **Locations and retries.** If the browser cannot save a switch between automatic and manual selection, the current connection stays in place. Stopping the VPN cancels automatic reconnection. A server-imposed wait still applies to the next attempt on the same account.
- **Devices and status.** The popup checks the latest state after a missing reply. An incomplete list cannot confirm a device removal. An expired IP reading disappears without disabling VPN controls.
- **Diagnostics.** Collection uses the account shown on the page. If a deletion fails and the original draft cannot be identified, the page asks you to choose a report before retrying.
- **Languages and keyboard navigation.** Locations with the same name have distinct labels. The popup distinguishes a rejected language change from one that has yet to be confirmed.

See the [installation and recovery guide](docs/INSTALLATION.fr.md#utilisation-et-reprise) for instructions in French.

## What changed in 1.1.7

- **Stopping the VPN.** A disconnect takes priority over a simultaneous settings or permission change. Editing an exclusion while disconnected no longer requests a new VPN session.
- **Accounts and devices.** Commands that depend on the displayed account are checked against that view. If the background service restarts and rejects a sign-out, the settings stay open so you can check the account and try again. A failed local cleanup after device removal can be retried without repeating the remote deletion.
- **Locations and status.** The extension saves the selection mode and destination together. It displays the current protection state while translations load and keeps the controls available when the public IP service is unavailable.
- **Diagnostics.** The page distinguishes an unreadable reporting preference from a disabled one. A failed deletion keeps the report available for retry. A background refresh no longer clears the error.

## Build from source

Use Node.js 24, then run from the repository root:

```sh
npm ci
npm run validate
```

Validation builds all three distributions under `dist/chrome`, `dist/edge` and
`dist/firefox`. To build without running checks, use `npm run build`. Individual
targets are available as `build:chrome`, `build:edge` and `build:firefox`.

Validation includes an unfiltered `npm run validate:tests` run to check that each
registered acceptance test passes exactly once. The [release checks](docs/TESTING.md#release-blockers)
also require a clean candidate commit and a complete native run on all three browsers.

Normal builds use the included graphics and a single lockfile. They do not need
production credentials or a personal browser profile.
Native browser tests use isolated profiles and synthetic services; their additional
requirements are described in [BUILDING.md](BUILDING.md).

## Contribute and report issues

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. Report
reproducible bugs through this repository's issue form. Account and billing support
are available through [FuzeVPN support](https://fuzevpn.com/en/contact.html).

Report security vulnerabilities privately as described in [SECURITY.md](SECURITY.md).
Do not include account credentials, proxy credentials, unredacted diagnostics or
browser profiles in an issue or pull request.

GitHub Actions validates the project and builds five candidate ZIPs for Chrome,
Edge, Edge Add-ons, Firefox and the shared sources. It rebuilds from the source
ZIP and compares the three distributions. Native qualification and store
publication are separate steps.

## Repository layout

| Directory               | Purpose                                                     |
| ----------------------- | ----------------------------------------------------------- |
| `src/core/`, `src/ui/`  | Shared domain logic and interface                           |
| `src/platform/`         | Platform contracts and native adapters                      |
| `assets/`, `manifests/` | Checked-in resources and target manifests                   |
| `scripts/`, `tests/`    | Build tools, regression tests and isolated native fixtures  |
| `docs/`                 | Architecture, installation, testing and third-party notices |
| `.github/`              | Validation workflow and contribution templates              |

Generated dependencies, distributions, packages and local test outputs are excluded
from Git. The source archive contains only the files needed to build and develop
the extension. Internal store documents and confidential material are kept outside
the repository.

## License

Project sources are covered by [MPL-2.0](LICENSE). Third-party assets retain their own licenses and notices, including Archivo, country flags and public suffix data. Public extension identity keys are not private signing keys.
