# FuzeVPN browser extensions

Shared sources for desktop **Chrome, Microsoft Edge and Firefox**, licensed under **MPL-2.0**. [FuzeVPN 1.1.20 packages and checksums](https://github.com/FuzeVPN/browser-extension/releases/tag/v1.1.20).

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

## What changed in 1.1.20

- **Diagnostic reports.** Turning automatic reports off works at the first click, even when the diagnostics page stayed open for a while. Before, the browser could have stopped the extension in the meantime: the click was lost and the box was ticked again with no message.
- **Older Chrome and Edge.** In versions 116 to 139, the extension failed at each start and blocked every page. It now starts there too.
- **Later browsers.** Mozilla is preparing new fields for the network rules of Firefox: the extension would have taken its own rules for changed ones and refused every connection. It now ignores the fields which Firefox leaves empty. In all browsers, it also leaves out a type of request which the browser no longer has.
- **Start-up.** Slow starts of the browser no longer add up once a connection has been renewed. Before, after five of them, even weeks apart, the browser could stay blocked until you opened the popup.
- **Privacy notice.** In Chrome and Edge, its paragraphs and links now have the normal text size of the browser, 16 px instead of 12 px, and follow the size you choose. Long titles stay inside a narrow window.
- **Popup.** On a dark system, it opens dark at once. A location which is refused is shown in the same frame as the other errors.
- **Security.** The scripts of the extension can only send requests to the FuzeVPN service and the two services which tell your public IP address.
- **Identity of the browser.** In Chrome and Edge, the extension asks for unlimited storage, which adds no warning. Without it, the browser can erase the identity of the device when the disk is almost full, or after 400 days without use, and then counts as one more device of the account. Other permissions are unchanged.
- **Maintenance.** About 2,500 lines of code which nothing needed are gone, and the rules against leaks are written once for all browsers. In Firefox, the diagnostics page and the privacy notice load much less code.

## What changed in 1.1.19

- **Startup and popup.** FuzeVPN reads the device ID and cached account data in parallel. The popup skips work on the location and device lists while they are closed. Browser permissions are unchanged.
- **Maintenance.** The background controller delegates commands to [domain modules](docs/ARCHITECTURE.md#organisation-du-contrôleur) while keeping one public API. [Automated checks](docs/TESTING.md#controller-and-module-boundaries) detect dependency cycles and limit function complexity. The updated Firefox validation tools no longer require npm audit exceptions.

## What changed in 1.1.18

- **Popup in a short window.** With a zoom of 125 % in Chrome or Edge, or on a low screen, the popup had to be scrolled whatever it showed. The pages you see every day now fit at 125 %, in every language: the drawing and the margins get smaller, and a secondary line, such as the subtitle of the sign-in page, can be left out. Messages and buttons stay. The longest messages, such as the one about another VPN extension, can still have to be scrolled there.
- **After signing out.** In several languages, the message shown after a sign-out had to be scrolled even in the usual popup. It now fits in all of them.

## What changed in 1.1.17

- **Popup without animations.** When animations are turned off in the system settings, the popup could keep changing its height, mostly while it showed an error or a blocked connection, and a click could miss its button. It now keeps one height, as it does with animations.

## What changed in 1.1.16

Versions 1.1.14 and 1.1.15 were not published: their changes are included here.

- **Ad blocker levels.** When the ad blocker is on, a new line in the settings opens a choice of three levels: Light, Balanced and Strict. Each one says what it costs, because the stronger ones can stop a feature of some websites from working. The choice is recorded at once and applies to all the devices of the account.
- **Other VPN and proxy extensions.** When another extension gives the proxy or WebRTC setting back, or is turned off or removed, FuzeVPN reconnects by itself, with no click. When it reconnects this way, it does not take the place of another VPN which is still in use, and it stays off once you disconnect. If the setting keeps being taken again, it stops after five attempts and waits for you to select Retry. You also have to select Retry in a few other cases, such as an earlier refusal by the service or, with the kill switch off, a proxy set by hand in Firefox. When that extension holds both settings, the popup now says that another extension manages the connection and tells you what to do, instead of blaming WebRTC.
- **Locations while protection cannot start.** If another extension or a missing permission stops FuzeVPN from starting, the popup now shows the cause with a list of locations you can use, or says that the list could not be read, instead of an endless refresh. The explanation stays open while you read it. A location you choose meanwhile is kept.
- **Computer clock.** When the clock of the computer is wrong by a few hours, FuzeVPN follows the time of its service and stays connected, usually with a short reconnection at most. If that is not enough, it makes a few more attempts by itself, then waits for you to select Retry. If the clock is corrected while FuzeVPN waits to reconnect, a page requested once the planned delay has passed is enough to bring the connection back. If the clock is set back while you are protected, recent versions of Chrome no longer tell the extension when to renew the connection: FuzeVPN then checks it by itself while you browse. After a long pause, the first page may have to be reloaded.
- **After a network outage.** Once the network is back, Retry reaches the service at once, and so does a new location while the connection is still in place. The next automatic attempt usually gets through as well. If the network failed while a new connection was being created, FuzeVPN sends the same request again for a few seconds, then asks the service what became of it. It reconnects by itself within seconds, or after about three minutes, instead of eleven. The first time a browser connects, that wait can still last eleven minutes: select Retry to reconnect at once. Before, a click could send nothing and delay the reconnection by several minutes. A wait set by the server still applies.
- **Server maintenance.** When the server you use is taken down for a few minutes, FuzeVPN tries again by itself, five times over about thirteen minutes. Only then does it ask you to choose another location. Before, it asked at once and stayed disconnected. A service which stops for a moment while your connection is being renewed no longer causes a long wait either.
- **Disconnecting.** The popup shows the disconnection as soon as you click, and says so if the browser takes more than four seconds to respond. If you disconnect while FuzeVPN is changing location, it keeps the location you had just chosen for your next connection. Signing out also completes when the service closes your account at the same moment.
- **Excluded sites.** A site you excluded from the VPN stays on your list, with its subdomains, when an update of the extension classes it as a domain shared by several sites. Adding a site while the VPN is off can no longer turn it on.
- **Clearer texts.** After an interrupted change of the excluded sites, the popup only asks you to try again: it no longer promises a block which it could not check. When protection stops without blocking your browsing, the tooltip of the toolbar button says so. Misleading words are corrected in Portuguese, Turkish, Dutch, Swedish, German, Arabic and several other languages.

The translations have not been reviewed by native speakers. If a text is unclear, please tell our support team.

## What changed in 1.1.13

- **Protection status.** If the browser withdraws site access, or another extension takes the proxy or WebRTC setting, the popup names the cause. FuzeVPN reconnects by itself once site access returns. The popup no longer shows "Protected" while browsing is cut off.
- **Kill switch.** With the kill switch off, a connection which fails or ends gives ordinary browsing back. Disconnect also completes when the browser refuses to save an excluded site.
- **Recovery.** A short network loss, sleep, a corrected clock or slow storage no longer holds the connection back for minutes. While the browser or the computer starts, the extension waits for a slow disk instead of refusing the first connection or blocking every page for half a minute. Repeated attempts are limited, and a wait set by the server still applies.
- **Choices.** A location, a setting or a disconnect chosen while another change is in progress is kept. A refused change says so.
- **Diagnostics.** A double click deletes only one report. A report queued under a wrong date is deleted one day after the clock is corrected.
- **Accessibility and languages.** The keyboard focus stays on a usable control in the diagnostics page. Screen readers hear a wait when it starts and when it ends. Unclear messages were rewritten in all seventy languages.

In 1.1.13, if the computer clock became wrong by several hours, the service could refuse to renew the session: FuzeVPN then stopped the protection and asked you to check the date and time. Version 1.1.16 follows the time of the service instead.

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

Run `npm run lint:firefox` to recheck the [desktop Firefox build](docs/TESTING.md#firefox-desktop-validation).
The command preserves Mozilla's JSON report and flags unexpected warnings.
Run `npm run audit:dependencies` separately to check the lockfile against the npm registry.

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
