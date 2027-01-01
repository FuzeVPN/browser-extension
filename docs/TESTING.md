# Validation scope

## Before opening a pull request

Run these commands from the repository root with Node.js 24 and Git installed.
Stage intended additions, renames and deletions before checking the inventory.

```sh
npm ci
npm run audit:publication
node scripts/release-inputs.mjs --check
npm run validate
npm run validate:browser -- --verify-only
npm run audit:dependencies
```

The publication checks inspect the public files, Git history and release inventory.
[BUILDING.md](../BUILDING.md) explains how to update it.

`npm run validate` runs Prettier, TypeScript, ESLint and Vitest, builds all three
targets, audits the distributions and checks Firefox with Mozilla's `addons-linter`.
TypeScript checks both platform aliases, including the shared worker with each adapter.
A third pass checks `src` without the Node.js and Vitest types: production code cannot
use their globals.
Chrome and Edge must match byte for byte outside `manifest.json`.
`--verify-only` independently reconstructs all targets in memory and compares them
with `dist/` without launching a browser.

`npm run validate` includes one unfiltered `npm run validate:tests` run. CI archives
the summary separately from the release packages. Run `npm run validate:tests`
directly to repeat the unit and acceptance checks alone. Its
`run.json` must show success, stable inputs, a zero exit code and no unhandled errors.
The full run also matches every named acceptance test in the
[stability register](../scripts/stability.json) to exactly one passing result. A
missing, skipped or duplicate test fails the run. The nine tooling items from 1.1.7
have separate checks in the browser, packaging and TypeScript suites. The 1.1.8
register adds twelve named checks. PU112 requires the forced-colours rendering
check in the `popup-audit-fixes` browser suite. A targeted run helps diagnose a
failure. Repeat the unfiltered run after fixing it.
On a busy machine, run unit and native suites separately to avoid contention.

## Controller and module boundaries

Use the following command to check a change to the controller in isolation.

```sh
npm run validate:tests -- tests/common/controller-composition.test.ts tests/common/module-dependencies.test.ts
```

The composition tests check prototype methods, independent workers, shared
startup promises, competing writes and short reconnect timers. The dependency
tests follow imports across `src` for both platform aliases, including types.
They also read every access of a controller domain to the controller, received only as
`this`, `context` or `controller`: a plain alias or destructuring is refused, because it
would hide a dependency. A cycle failure prints the path back to the
first repeated module. Each controller file may depend on at most 15 other
files in the controller. The total limit is 381 directed file pairs, including
`state.ts`. Multiple calls from one file to another count once. Deferred
callbacks still need runtime tests.

`npm run lint` enforces a cyclomatic complexity limit of 20 and a limit of
100 lines per production TypeScript function, excluding blank lines and
comments. Both limits apply to callbacks. See the [controller map](ARCHITECTURE.md#organisation-du-contrôleur)
for the responsibilities of each domain.

## Regression checks for 1.1.12

- For DG5, reject the session cleanup after a manual send. Test drafts saved
  in the main batch and in recovery. Delete the receipt before the first retry,
  restart twice and reopen assistance. The report must stay absent and unavailable
  for export. Count exactly one upload.
- Fail the cleanup again, delay its confirmation or reject the local deletion.
  Keep the receipt and allow a fresh deletion attempt. Exercise eviction from
  a full delivery queue in the same worker. An earlier session write cannot
  confirm a later cleanup.
- For DG113, fill all twenty draft slots and save a replacement in recovery.
  Delete the receipt before and after the retry alarm. Verify that every other
  draft and the replacement survive both restarts.

## Regression checks for 1.1.10

- Reject the primary session write, prepare two drafts, then restart before the
  first alarm. Check that the missing reports survive and that the recovery
  entry clears on merge. Verify ownership changes, a deletion before restart,
  a full store after a failed post-send cleanup and delayed receipt restoration.
- Reject both writes, then allow reads to trigger a new attempt. Free a slot
  after a partial load and verify that a failed deletion leaves the draft
  temporary until the successful deletion and replacement are committed together.

## Regression checks for 1.1.9

- Fail a draft write, read and export the temporary copy, then restart either
  before or after a successful retry. An earlier in-flight write cannot confirm
  the later draft. Filling the local store and filling the upload queue have
  different feedback. Test an unreadable draft as well as a readable copy.
- Check the earliest scheduled upload across multiple reports, an active upload
  alongside a delayed one, and hiding and restoring the page.
- In the location dialog, compare empty loading, failed and confirmed catalogues.
  Search the complete numbered name of a duplicate. Toggle a favourite with the
  keyboard at the bottom of a long list and check the focused button's bounds.
  Compare the active filters in forced colours. Check both RTL and LTR layouts.
- Verify unknown, inactive and active subscription cards, localized counters,
  explicit Chinese script choices and location IDs of lengths 200, 201, 256 and 257.
- Package Chrome and Edge individually with the peer absent, stale and matching.
  Exercise recovery in an isolated fixture after interruption between linking a
  ZIP and its checksum. Changed bytes or an orphan checksum must fail.

## Native browser checks

`npm run validate:browser` checks each build and runs Chrome, Edge and Firefox
in sequence. Running them in parallel can cause local port conflicts. Use isolated
profiles, synthetic accounts and loopback fixtures. Keep all profiles, captures,
certificates and reports out of Git and release packages.

On Windows, a long profile path can prevent Edge from opening the extension or
completing a disconnect. For persistent Chromium profiles, use
`createChromiumProfile()` from `scripts/validation-common.mjs`. It creates a fresh
directory under `node_modules/.cache/validation` independently of the temporary
directory and the report destination. Reuse the returned path only for restarts
within the same scenario. The `diagnostics-integration` report records the profile
path relative to the checkout in `profileDirectory`.

Chromium uses Playwright and the versions listed in
[the Chrome toolchain](../scripts/browser-toolchain.json) and
[the Edge toolchain](../scripts/browser-toolchain-edge.json). Only the Edge browser
version is a minimum. The runner records the actual version. Install the tools
before running preflight. See [BUILDING.md](../BUILDING.md) for executable overrides.

```sh
npm run validate:browser -- chrome --preflight
npm run validate:browser -- edge --preflight
npm run validate:browser -- chrome web-login-ui popup-regressions
npm run validate:browser -- edge diagnostics-integration session-renewal
```

The last two commands run selected suites. For each full Chromium run, check
`summary.json` for `completeMatrix`, `success` and `inputFilesStable`. Each suite must
complete with a readable report, at least one check and no failures or page errors.

During startup, a 503 from an account or device read must leave the connection
in `connecting` until the attempt finishes. In the retryable outage fixture, the
first `blocked` result must include a future deadline matching the native alarm.
Check the 70 languages between the planned retries, without moving the alarm: the
connection retries by itself on a slow computer, and its requests are not those of a
language. `checkBetweenRetries` in `tests/browser/observations.mjs` waits for the next
retry before a window ends, and makes again, once and in full, a check which outlasted
its window. Inside each window the alarm must not change, and no request may be sent
except the existing ad blocking read when opening Settings. A catalogue which exceeds the
1.5-second limit of the extension is asked for once more; any other refusal fails. The
report records the windows, the repeated checks and the slow catalogues. The alarm must
clear after an explicit retry.

In `device-identity`, a check which fails because a local read took more than one second is
made again, twice in a run at most. Before calling a run clean, read `slowReads` in its
`report.json`: it names these checks. A check which expects a refusal may take such a read
for it, and is then not named.

### Scheduled native suites

`native.yml` runs on GitHub Actions on demand and every Monday. The Windows job runs
Chrome, Edge and Firefox in sequence. Two independent jobs run Chrome on Ubuntu and
macOS. Each job checks the installed versions before running the browser suites.
The workflow uses no repository secrets. Other workflows run independently.
GitHub retains the evidence for 14 days.

A slow computer can cut a suite after its ten minutes: compare the durations in
`summary.json` with a local run before looking for a defect. These runs replace neither
the release qualification nor the real-account test. A green result on Linux or macOS
proves nothing about sleep or the real service.

## Firefox native prerequisites

Qualification runs on Windows and requires Firefox 160.0.1, geckodriver 0.37.1,
Node.js 24.16.0, Python 3.12.14 and `cryptography` 50.0.2.
Firefox 140 is the minimum desktop version for installing the extension.
Install the matching tools in advance. `PYTHON_EXECUTABLE` is required. Set the
other variables only for custom paths. In PowerShell:

```powershell
$env:FIREFOX_EXECUTABLE = 'C:\Program Files\Mozilla Firefox\firefox.exe'
$env:PYTHON_EXECUTABLE = 'C:\path\to\python.exe'
$env:GECKODRIVER_EXECUTABLE = 'C:\path\to\geckodriver.exe'
npm run validate:browser -- firefox --preflight
npm run validate:browser -- firefox
```

Without `GECKODRIVER_EXECUTABLE` the runner expects an existing
`node_modules/.cache/firefox-validation/geckodriver-0.37.1.exe` after `npm ci`.
It never downloads a driver. The preflight checks versions without opening Firefox.

The wrapper runs all four modes in order, clearing inherited `FIREFOX_*_ONLY` and
`FIREFOX_LOCATION_AUDIT` selectors. A failure stops the sequence. Each mode must
report success, an unchanged distribution and at least the following number of
distinct named checks, all passing.

- `web-auth-only` requires 19 checks, including sign-in, PKCE callbacks, the height of
  the popup when the system asks for less motion and a click on Sign out in Settings. Verify that restarting the event page leaves protection
  off without creating another session. Chromium exercises this in `logout-contracts`.
- `consent-only` requires 12 checks for native diagnostic permission and consent.
- `proxy-conflict-only` requires 10 checks for competing browser settings.
- `full` requires 72 checks for network behavior, restoration and the UI.

The full report must also include all eight [restoration checks](../tests/browser/firefox/qualification.mjs).
They cover requests from an open page, a request that wakes the event page,
three cached-location cases with delayed API responses, disconnected browsing,
a missing selection and a location retry. The waking request case checks a fresh cache.
In the delayed cases the fixture deliberately ages the cache and records when the
request arrived, the popup observation during the hold and the release of the reply.
A fast response or a missing request cannot satisfy these cases. Reads and their
predicates share a 15-second deadline by default. Each Firefox mode has ten minutes.

A check waits for the event it is about rather than for a fixed time, which a slow
computer would outlast. Three of them may ask again, for a cause which they verify,
and the report says so. Before calling a run clean, read `repeatedLanguages` (a
language catalogue which took more than 1.5 seconds, twice in a run at most),
`overran` (a start-up which had no time to verify the connection, once) and, in
`consent-only`, `measuredAgainAfterMs` (an address whose new measurement had failed;
`null` otherwise).

In the Firefox device recovery scenario, freeing the quota slot must produce
one deletion and a single new session request for the newly enrolled device.
The replacement key must match the one used before the quota refusal. Inspect
`quotaRecovery` in the full report for the last observed state and request
counts, including the initial refusals. The device identity tests simulate a
stalled IndexedDB reopen between enrollment and the first proof. They also
check replacement of the connection after closure or a version change.

## Test with a real account

Before sending a release to the stores, follow the
[test sheet](../tests/manual/ESSAI-REEL.fr.md), written in French for the owner. It covers
what no fixture does: an update of the installed version, the browser closed and opened
again, a restart of the computer, sleeps, more than an hour of use, a real competing VPN
extension and the real service.

Its witness, [`address-witness.html`](../tests/manual/address-witness.html), opens from the
disk. It reads the visible IPv4 address every two seconds and turns red when the home
address appears while protection is requested. Its journal survives a closed browser and
shows the missing answers, the sleeps and the clock changes. Its content security policy
allows no request but that reading. It checks neither IPv6, DNS nor WebRTC.
`tests/common/address-witness.test.ts` runs its script without a browser.

## Release qualification

From a clean checkout of the candidate commit with all three distributions built,
run `npm run validate:browser -- --qualify`. The runner checks the release inventory,
executes the complete browser sequence and requires exactly one fresh report per
Firefox mode matching the candidate distribution. Each Chromium target requires one
complete matrix. The verifier compares the source and build inventories, manifest
and worker hashes, every suite execution and its own report. It counts checks from
the reports. It verifies the commit and
source and distribution hashes again before writing `qualification.json`. Match
this evidence to the exact candidate before publication. A successful CI build
alone does not qualify a commit.

For packaging, run `npm run package` followed by `npm run verify:sources`. The
second command installs dependencies from the extracted source archive and compares
the three rebuilt distributions byte for byte. The publication tests cover stale
builds, incomplete archives, concurrent packagers and recovery after interruption.

### Release blockers

Keep one record per baseline and finding in `scripts/stability.json`. The status
`corrected` refers to implementation. It does not replace passing evidence or a
review. Reopen a finding when its acceptance test or an equivalent path fails.
The qualification command rejects open or deferred P1 and P2 items before starting
the browsers. Record optional follow-ups separately. Retain the full passing unit
report, independent review and native evidence for the same candidate before release.

## Limits of the evidence

The fixtures exercise synthetic accounts, API responses and browser profiles.
They cannot establish production sign-in, store installation, real provider
availability, minimum-version compatibility or every OS DNS, public IPv6 and
STUN/TURN path. The reports identify the browser versions actually used.
Screenshots cover the popup document at popup width and the assistance page.
Toolbar anchoring and screen reader behavior require separate checks.

## Firefox desktop validation

`npm run lint:firefox` checks the built manifest against the source and runs
Mozilla's validator on the complete Firefox distribution. The build rejects
`gecko_android`, which would [enable Android distribution](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/browser_specific_settings#gecko_android).
Firefox supports [built-in data consent](https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/)
from desktop 140 and Android 142. The validator also checks the desktop minimum
against Android. Its JSON report is printed unchanged.

Errors, inconsistent counts and unexpected warnings fail validation. A single
Android warning about `gecko.data_collection_permissions` is informational only
when its code, description, file and the desktop 140 target all match. A clean
report also passes. [Regression tests](../tests/common/firefox-validator.test.ts)
cover the decision and the parser used by the validator.

## IP observation recovery

The popup measures public IPv4 through `api.ipify.org` in both direct and VPN modes.
If that request fails, hangs or returns an invalid address, it tries the plain-text
IPv4 service `ipv4.icanhazip.com`. A primary request still unanswered 750 ms after it
is sent no longer holds back the fallback: both run, the first verified IPv4 wins and the other request
is cancelled. Each provider has a three-second limit within an eight-second
observation deadline. IPv6 is rejected. Each request uses the selected
route; a refused route stops the observation without contacting another provider.

On a new VPN route, the first display probe waits 500 ms after the connected state.
If a provider fails at the transport layer (including a rejected proxy CONNECT),
that provider can be tried again in up to three rounds, with 500 ms between rounds.
The original eight-second deadline includes these waits. HTTP errors, invalid
addresses and rate limits do not trigger this loop; diagnostics and direct probes
keep their existing behavior. Connection and disconnect commands never wait for it.

The visible popup polls every five seconds. A successful reading is cached for
thirty seconds. A failed reading normally expires after five seconds. HTTP 429
pauses the affected provider for thirty seconds to ten minutes, based on
`Retry-After`. The cooldown uses elapsed time so a system clock rollback cannot
extend it. If both providers are paused, the earlier retry time applies.

A previous VPN IPv4 can appear while a new measurement runs. The cache keeps
verified addresses per location across sign-outs for up to thirty days and
sixty-four locations. Confirming the same address refreshes its eviction order
even when storage writes are throttled. Test that a stalled cache read leaves the
popup usable, a late read cannot overwrite a fresh result and a final measurement
failure clears the remembered address. Direct addresses and IPv6 must stay out
of this cache.

The native fixtures exercise a refused startup tunnel, HTTP failure, a hanging
primary and an IPv6 response. Between Firefox fallback cases, wait for the direct
measurement after each deliberate disconnect. Count all requests from before the
next connection attempt. Each fallback case must show one primary request and one
fallback request, both on the VPN route. If both providers fail, the VPN and its
controls remain usable. Check session attempts and creations before, during and
after the failure. Recovery must not create another VPN session.

## Connection progress and local failure journal

While a connection, a credential refresh, a disconnection or a change of the site
exclusions is in progress, the temporary traffic guard must not replace the busy state
with the recovery panel, nor must an error which was already there beside a disconnection
or a change of the exclusions. The popup keeps progress visible. During a connection or a
credential refresh, location changes are disabled and the disconnect command stays
available. Without an account no status card can say that a disconnection is in progress:
the recovery panel stays, and says it. Actual failures
and unverified protection still show the recovery panel. Its button does what the state
calls for: read the account again, finish an interrupted change of the exclusions, lead to
the sign-in form or reconnect (`src/ui/popup/recovery.ts`). Reconnecting first finishes
such a change, before any session is created.

Assistance can export `fuzevpn-connection-journal.json` without running or sending a
diagnostic report. The journal records bounded state transitions, command outcomes,
catalogue membership and local/API failure classifications. It contains no account or
location identifiers, credentials, public IPs, URLs or free-form error text. It retains
at most 200 entries from the last ten minutes, in the memory of the worker only: an export
covers the current worker lifetime. An older entry is neither counted nor exported, and
leaves the memory at the next access or when the worker stops. The journal writes nothing
and sets no alarm, so a browser storage which fails or never answers cannot hold it.

The ten-minute retention of the diagnostic history, which is stored, is enforced by an
alarm, which starts a worker when none is running. A start-up which finds what the
previous one left is not recorded there, and schedules no purge: an idle browser would
otherwise start a worker, restore the account and query the API every ten minutes for as
long as it stays open.

The popup asks for the network state every five seconds. An answer which succeeds is not
written to the diagnostic history: it would fill its two hundred entries in a quarter of
an hour and call for a purge of its own. A failed one is recorded, and a success still
ends the count of the failures which preceded it. The purge alarm is set again only when
its deadline changes or after it fired, the drafts are rewritten only when a count ends,
and the diagnostics state is sent to open pages only when it differs from the one last
sent. Unit tests count the storage writes, alarm calls and broadcasts of each case; a
native Chromium check counts the history entries around five polls.

A sign-in which fails with no account before or after it keeps the history: its failure is
what the next report has to show. Any account before or after a sign-in still starts a new
history, including the return of a previous account.

A browser call which never answers cannot hold the diagnostics. The service bounds each
wait for storage, alarms or the data consent, never the write itself, so an older write
cannot overtake a newer one. Test a call which never returns as well as one which fails,
and an alarm answer which arrives after its deadline.

A stored upload dated later than the current time was queued before the clock was set
back. Its day of retention starts again at the correction, and its next attempt keeps the
delay it had. Sends dated in the future do not count towards the hourly limits.

The diagnostics page returns the keyboard focus to the control of a completed action, or
to the nearest usable element which does nothing on Enter. It never takes a focus which
the user moved. The second click of a double click never deletes a report.

A manual connection retains its explicitly requested location from the catalogue at
the start of that operation. If the refreshed catalogue drops that row, the controller
still makes the normal signed session request for that exact target. The API decides
whether to accept it. Successful sessions retain their location metadata through the
existing session metadata cache without adding the row back to the catalogue.

Regression checks cover this catalogue change, actual API refusals, unknown targets,
automatic selection from the fresh catalogue, cancellation and fresh subscription
checks. A location already absent when the operation starts remains subject to the
normal catalogue check. The journal distinguishes local rejection from an API response.

## Lifecycle regressions

Replay overlapping operations and late replies with the unit fixtures. Start
with the suites that exercise the affected path.

```sh
npm run validate:tests -- route-guard-worker.test.ts audit-disconnect-ledger-retry.test.ts
npm run validate:tests -- diagnostic-service.test.ts reaudit-consent-context-integration.test.ts
npm run validate:tests -- latent-popup-communication-retry.test.ts latent-diagnostics-page-poll-error.test.ts
npm run validate:tests -- idle-route.test.ts retained-selection-guard.test.ts discarded-proxy-creation.test.ts
npm run validate:tests -- latent-suspension-cause-restart.test.ts permission-return.test.ts held-setting-cause.test.ts
npm run validate:tests -- server-delay-cause.test.ts local-storage-refusal.test.ts suspended-startup-account.test.ts
npm run validate:tests -- idle-command-failure.test.ts location-list-refusal.test.ts
npm run validate:tests -- passing-refusal-retry.test.ts renewal-without-network.test.ts startup-retry-alarm.test.ts
npm run validate:tests -- abandoned-creation.test.ts exclusion-change-lost-connection.test.ts legacy-device-identity.test.ts
npm run validate:tests -- expired-session-reader.test.ts clock-set-back-retry.test.ts device-clock-behind.test.ts
npm run validate:tests -- clock-set-back-session.test.ts kept-user-choices.test.ts popup-unread-settings.test.ts
npm run validate:tests -- wrong-device-clock.test.ts refusal-server-time.test.ts page-request-reconnection.test.ts
npm run validate:tests -- server-delay-sleep.test.ts
```

- Disconnect or sign out during a preference update, permission change or location
  write. Check that the operation finishes without starting another connection.
  Restart with pending cleanup and verify that the next attempt can finish it.
- Leave protection requested without a session: save an exclusion after a refused
  connection, start a worker after the session ended, let another extension take
  the WebRTC setting for a weaker policy. With the kill switch off, the controller
  must give its route back at the end of the change or of the start-up, so that
  ordinary browsing works.
  With the kill switch on, the same cases must stay blocked. The route must also stay
  during a start-up or a connection attempt, while an exclusion change is unsettled,
  and after a start-up refused for a missing permission, whose repair reuses it, as
  long as an unexpired session is stored.
- Supersede a connection, a location change and a renewal while each installs its
  session. The session given back to the server must be neither authorized nor stored.
- Deliver a settings or permission change while a connection failure is being
  recorded. The change must wait, and the failure must keep its cause and its block.
  An explicit stop must not wait.
- Choose the location in use while a protection setting is being applied. The
  setting must be in force before the connection is announced as protected.
- Suspend requested protection with each refusal, then read the account and the
  devices, change a setting and start several workers. The reason must stay until the
  user resolves it, and the account and the locations must still be read. When session
  storage refuses writes, only an open popup reads them. A state stored without a cause,
  or with an unknown one, must start without a made-up reason.
- Remove site access or private browsing access while protection is requested, then
  grant it again, both with the worker running and stopped. The connection must come
  back.
- Let another extension take the proxy, the WebRTC setting, or both, then give them back,
  with and without the kill switch, the worker running or stopped. The connection must come
  back once, by itself, after the last one. It must not come back after a disconnection, nor
  hide an earlier refusal of the service. While the proxy of another VPN is in service under
  the one which left, it must not take its place: only its message is withdrawn. Two
  extensions which contend for a setting must stop the automatic retries after five.
- Schedule a retry for a server delay or an unanswered creation. The popup must
  announce the date of the alarm, and the next worker the same one.
- Refuse each write and read of local storage in turn. With an account open, the error
  must name storage, and the traffic guard only when it failed. With none open and none
  left to read, the published error is the generic one, so that sign-in remains available.
- Answer 401 to the location list alone. The account and the connection must stay.
- Refuse one local read, write or alarm, or answer nonsense once, during a renewal and
  during a reconnection. A valid session must stay, and the connection must come back by
  itself. A refusal which lasts must end the automatic retries after a few attempts.
- Cut the network before a renewal. No session may be asked for, and the renewal must
  succeed once the network is back, without the eleven minutes of an unanswered request.
- Cut the network for a few seconds while a session request is in flight. The same request
  must be sent again and create one session. Lose only its answer: the session which the
  server kept must be ended and the connection must come back within a minute. Lose the
  request itself: it must come back within three minutes, and no second session may be asked
  for before the server refuses the first proof. Do the same with a renewal: the session in
  use must go on. When the server cannot list the sessions, the eleven minutes must stand.
- Change a setting or a permission while a session request is in flight, then end that
  request in every way. The connection must resume, or its failure must be reported. It
  must not resume after an explicit stop, nor ask for a second session while the first
  one may exist.
- Fail the connection while an exclusion change is being applied. The saved list must
  not be reported as failed, and the connection must be retried.
- Let a session expire, or a retry fall due, without delivering its alarm. The next read
  of the state must do what the alarm would have done, once.
- Set the clock back while a retry waits, in the same worker and before the next one
  starts. The retry must wait its delay at most once more, and never less than a delay
  which the server imposed. After a network failure, the next worker must retry at once.
- Do the same with the alarm kept silent and no window open, as Chrome 153 and later may do
  with an alarm which is set again. A page asked for once the delay has passed must bring
  the connection back, with one attempt. Pages must never disturb a connection in use, even
  with the clock hours ahead, nor begin a start-up while storage cannot be read.
- Set the clock back while a session is in use, with every alarm of the extension kept silent
  until the clock has caught up, as Chrome 153 and later do. While pages are requested, the
  session must be renewed on time, again and again, with no window open. The worker must stop
  as usual when nothing uses it, and the first page after that must bring the connection back.
- Take the chosen location off the list while protection is on, as its maintenance does. The
  connection must come back by itself when the location returns, and must ask for another
  one after a few attempts when it does not.
- Answer the read which precedes a renewal with a server error. No session may be asked for
  while the renewal can still wait, and the session must be renewed before it ends when only
  that read fails.
- Impose a delay from the server, then sleep, with a browser counter which stops during the
  sleep as on macOS and Linux. The wait after the wake must never exceed that delay, and
  nothing may claim protection meanwhile.
- Run with a clock which is minutes behind the server. Each session must be renewed
  before the server ends it, after a worker restart as well.
- Run with a clock which is hours behind or ahead of the server, then put it right, with and
  without a worker restart. Sessions must follow the time which the server gives with its
  refusal, at the cost of one more request, and the difference must be forgotten once the
  clock is right. If the server does not give its time, the protection must not be shown
  after the end of the session, and must be retried a few times.
- Set the clock back while a session is in use, in the same worker and before the next
  one starts. The session must be renewed before the server ends it. Credentials which
  the proxy refuses after they have served are replaced once, never twice in a row.
- Lose a permission or the control of the proxy during a change of location. The
  protection must resume at the location asked for.
- Switch accounts or restart the worker with a popup open. Old account commands
  must leave the new account untouched. A command refused with the view of a stopped
  worker is sent once more to the same account, then announced. A failed location write must preserve the previous mode and target.
- Refuse a device-list refresh or local identity cleanup. Verify that a retry
  refreshes the correct account and does not repeat a successful device deletion.
- Simulate delayed storage reads, unavailable consent and a refused history
  purge. History and drafts must stay with their owner. A stale page cannot clear
  another account's history. A failed purge remains visible and can be retried.
- Refuse deletion with two drafts present. If the owner is confirmed and the
  original draft is still listed, check that it is selected again. Otherwise
  require an explicit choice, even if a later read restores the draft. Check
  that an automatic read preserves the error and a retry deletes only the
  intended draft. Reopen the page to verify persistence.
- Block a translation request while switching accounts. The previous account must
  disappear immediately. If sign-in would disconnect the VPN, a click during
  translation must not authorize it. Require a fresh click after the requested
  translation or the fallback warning appears.

## Account session renewal

The unit suites drive the session manager against a fake server which applies the
rotation rules of the API: one conversion per classic session, the same tokens for a
repeated request, and the end of the session for a different request made with a
retired refresh token. They cover the request stored before it is sent, lost answers
recovered by the same or the next worker, every answer of the contract (`400`, `401`,
`404`, both `409`, `429`, `5xx`, network), delays kept across workers and unaffected by
a change of the system time, concurrent requests, logout with the refresh token, and
the removal of stored tokens once their account leaves storage. The controller suites
check that an account stays signed in beyond its sign-in expiry, that a renewal failure
is a network error which leaves no proxy creation in doubt and never signs the account
out: only a refusal by the server or the end of the right to renew does.

The native `session-renewal` suite runs the built Chrome and Edge extension against a
synthetic API with the same rules: conversion at sign-in, the access token on every
account route, the tokens stored in their own record only, renewal when the popup
opens, a lost answer recovered after a real worker restart, logout with the refresh
token, and a refused renewal. It shifts the clocks of the worker instead of waiting an
hour. The other native suites answer `404` to the conversion and keep exercising classic
sessions. Firefox shares this code and its native suites run on classic sessions: no
native Firefox check converts a session. None of these checks contacts the production
API, so they do not establish that the deployed server applies the contract.

## Popup opening and interaction

The popup waits for a confirmed account state before choosing a view. A waiting
message appears after 1.5 seconds. A failed initial read or a ten-second timeout
offers a retry without showing the sign-in form. The first eligible account state
triggers one refresh even after a failed initial read. The popup fetches language
catalogs concurrently and can render a changed account while translations load.

A command of the user which another change interrupts is never dropped in silence. The
main banner, or the dialog the command came from, says so until the state holds what was
asked, the account changes or a new command answers it (`src/ui/popup/abandoned-command.ts`).
A connection given up for a disconnection is not announced. A disconnection keeps the
location which was being changed to; where it could not, the popup says that the previous
one stands. `popup-abandoned-command.test.ts` runs these cases against the real controller,
and `stop-during-location-change.test.ts` stops the real worker at each step of a change.

A disconnection shows at the click and is said to be slow after four seconds, counted from
the click or from the opening of the popup. `popup-stop-feedback.test.ts` runs these states,
and the two `native-read-deadlines.test.ts` stop a worker whose browser is late or silent.

A control which leaves the page with its state hands the keyboard focus to what replaces
it: the button of the recovery panel, or the status. The main button never takes it, so
that pressing the same key again cannot disconnect.

Replay these Chromium suites after changing the popup or assistance page.

- `popup-regressions` samples the signed-in popup frame by frame. The sign-in
  view must never flash. Location, device and excluded-site lists are built when their
  dialogs open.
- `popup-audit-fixes` checks keyboard focus, slow and missing replies, and DOM
  writes. Unchanged state must leave the page alone, including open dialogs. It also
  asks for less motion, as a system without animations does, and requires the same settled
  layout as usual. `web-auth-only` checks this in Firefox at every frame, on the page which
  waits for the sign-in. Playwright asks
  for animations unless told otherwise, and Firefox follows the system: a run on a machine
  with animations does not cover the other case by itself.
  Last, it shows nine pages in all seventy languages: none may scroll in the usual window
  of 600 px, nor the ones of every day in the 480 px left by a zoom of 125 %.
- `web-login-ui` checks layout, recovery after timeouts and the warning before
  disconnecting. `web-auth-integration` cancels a real sign-in window from the
  popup and starts a second attempt. On Firefox, closing the native window tests
  cancellation separately.
- `site-exclusions-ui` follows focus after keyboard removal, types again a listed
  site which became a public suffix and checks letter spacing in Arabic, Persian,
  Urdu and Pashto. `diagnostics` checks the same languages on the assistance page.
- `proxy-conflict` uses a second test extension to take and release proxy control.
  Verify the warning, retry while the conflict remains and recovery afterwards.
  Firefox repeats the scenario in `proxy-conflict-only` and checks the warning
  in all seventy languages.
- `ad-blocker` checks the account preference when settings open, persistence
  during a live session, error messages and sign-out. It chooses a level by click
  and by arrow keys, and checks that changing the switch keeps the level of another
  device. `popup-audit-fixes` shows the levels in all seventy languages and both
  themes. Firefox also exercises the setting against its real background. The service applies this preference.
  These tests use a synthetic API and do not measure ad filtering.

Chromium page tests collect uncaught exceptions and window error events, including
resize observer errors. Firefox also checks focus and repeated rendering against
the real background. The fixtures open the extension document in a tab. Check
toolbar sizing on small or zoomed screens separately.

## Diagnostic reports refused for their session

A report which the server refuses with `401` waits for another session of its account,
and holds back the later reports of that account. The delivery state keeps a digest of
each refused token, never the token: a worker which starts recognizes a refused token and
keeps waiting, and sends with any other one, which the refusal did not concern. A state
stored by an earlier version says a session is required without saying which token was
refused: one attempt with the current token settles it. The unit suite starts successive
workers over the same stored state, with the refused token, another one, two refused
tokens, such an earlier state, and unusable digests. It also checks that the account leaves
the stored state once its last report and its hourly quota are gone, unless automatic
reports are on. No native suite covers this path.

## Worker start over a protected connection

On Chromium, a worker which starts over a connection found exactly in place no longer
closes the traffic guard. The unit suites start a second controller over what the first
one left, with a guard which can attest its rules: they cover the guard kept open, with
no intermediate state published, and every case which closes it first as before: a
platform which attests nothing, altered rules, no allowance, an expired session or
account, a proxy another extension took, unreadable exclusions, protection not requested.
They also cover what closes it during the restoration: a device recovery, a failure
midway, a guard which no longer reads as open, an explicit disconnection, and a later
restoration of the same worker. The Chromium adapter tests cover the attestation itself,
which reads only and refuses any rule which differs.

The native `capacity-integration` suite exercises an HTTP 503 with a 120-second
`Retry-After`. An explicit stop cancels the reconnect alarm. An early click must
create no session. The fixture waits for the actual deadline without changing
the clock, then checks that the next click creates exactly one session.

The same suite shifts the synthetic server by three hours in each direction and requires that
the `Date` header of the refusal dates the next proof. It then keeps the reconnection alarm
silent with the popup closed, and requires that a blocked page brings the connection back,
through a worker which runs and through a stopped one whose retry was dated before the clock
went back. It never moves a clock of the browser: a real correction of the system clock has
to be tried by hand, once, in a virtual machine. The native Firefox suite checks that the
`Date` header of a refusal is readable there too.

The same suite stops the worker over a live connection, lets
an ordinary page send a request every ten milliseconds for a second and a half, longer on
a machine too slow to send more than fifty in that time, and requires that none fails. Firefox attests in the same way; its native suite stops the
event page under an open page which keeps sending requests, and requires that every one
passes. Both platforms also start the worker with a request which meets a proxy challenge
(`proxy-auth` on Chromium), and require that it is answered. The synthetic proxy does not
exist: these checks establish that requests are not blocked by the extension, not that
they reach a tunnel.

The suites which stop the worker note its stop when the browser reports it. Reading the
latest state of the worker afterwards misses a stop which a page undid a moment later.

## Interrupted stops

`tests/common/interrupted-stop.test.ts` interrupts a disconnection and an account closure
at each local step, then starts another worker over what the first one left: the VPN must
stay off, and the account closed when that was asked for. It also refuses each step once,
which must not be noticed, and for good, which must be reported. A connection, or another
account, must withdraw the order first. The adapter and storage suites cover the calls
which never answer. To exercise it by hand, disconnect and end the browser process within
the same instant, then start it again. No native suite covers this path.

## Account refresh at worker start

A worker which starts no longer reads the profile, the subscription and the catalogue
from the API when an earlier worker of the same browser session did so less than an hour
before. The unit suites start successive controllers and workers over the same session
storage. They cover the absence of any account request within the hour, at the purge
alarm included, and the kept catalogue shown from the first publication. They also cover
the refresh once it is due, its failure and its refusal by the server, the popup's
refresh and a connection, which read the API whatever the age, a restored protected
connection, and the record itself: named by a digest, never returned to another account,
removed at logout, ignored when unreadable or invalid.

The unit tests use simulated browser services. The Chromium wake-up case also
records all intercepted API routes from the restart through the observation window
and the following 1.5 seconds. Firefox checks the disconnected case for 12 seconds.
These observations cover the measured windows only.

## Development dependency audit

Use `npm run audit:dependencies` with online npm access. The command rejects
offline mode and explicitly includes development, production, optional and peer
dependencies even when npm would normally omit some of them.

Dependency audit results apply to the versions checked at the time of execution.

The check rejects inconsistent reports and blocks high or critical advisories
unless a current exception covers the affected package.
[Exceptions](../scripts/dependency-audit-exceptions.json) specify an advisory,
package, reason and last accepted date. The list is currently empty. Unit
tests use a simulated registry and reject new exceptions for the validator's
`domutils` and `parse5` dependencies.

In CI the audit has its own job, which fails without holding back the packages: an
advisory on a development tool must not delay a release which does not contain it. Look at
that job before publishing all the same.
