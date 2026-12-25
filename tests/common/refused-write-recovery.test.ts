// SPDX-License-Identifier: MPL-2.0

import { recoveryAction } from "../../src/ui/popup/recovery";
import { popupSnapshot } from "../../src/ui/popup/snapshot";
import { authenticatedState, createHarness, proxySession, UNAUTHORIZED } from "./helpers";

type Harness = ReturnType<typeof createHarness>;

const WRITES = [
  ["securityStorage", "write"],
  ["securityStorage", "writeStopOrder"],
  ["securityStorage", "writeTemporaryGuard"],
  ["storage", "writePersisted"],
  ["storage", "writeTransient"],
  ["storage", "clearTransient"],
  ["storage", "clearPersisted"],
] as const;

/** Refuses the write of this rank, and those after it when the refusal lasts. */
function refuseWrite(h: Harness, rank: number, lasting: boolean) {
  const writes: string[] = [];
  let refusing = true;
  for (const [store, method] of WRITES) {
    const target = h[store] as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const write = target[method]!.bind(target);
    target[method] = async (...args) => {
      const at = writes.push(method) - 1;
      if (refusing && (lasting ? at >= rank : at === rank))
        throw new Error("QUOTA_BYTES quota exceeded");
      return write(...args);
    };
  }
  return {
    reached: () => writes.length > rank,
    refused: () => `${String(rank + 1)}: ${writes[rank]!}${lasting ? " and all after it" : ""}`,
    accept() {
      refusing = false;
    },
  };
}

const offered = (h: Harness) => recoveryAction(popupSnapshot(h.controller.getSnapshot()));

/** Does what the popup offers, once storage accepts writes: whether an account ends up usable. */
async function recovers(h: Harness): Promise<boolean> {
  if (offered(h) === "read_account") await h.controller.ready({ retryProfile: true });
  const shown = h.controller.getSnapshot();
  h.api.sessions = [proxySession("after-the-refusal")];
  // An account whose removal was refused is still shown, to be closed again.
  if (shown.profile && shown.logoutOutcome) return (await h.controller.logout()).ok;
  if (shown.profile) return (await h.controller.connect("frankfurt-01")).ok;
  // Nothing else is offered than to read the account again.
  if (offered(h) === "read_account") return false;
  return (await h.controller.login("client@example.com", "test-password")).ok;
}

async function signedIn(connected: boolean) {
  const h = createHarness({ persisted: authenticatedState() });
  h.identity.deviceId = "browser-device-1";
  await h.controller.initialize();
  await h.controller.refreshAccount();
  if (connected) await h.controller.connect("frankfurt-01");
  return h;
}

async function sessionOver(connected: boolean) {
  const h = await signedIn(connected);
  vi.spyOn(h.api, "getProfile").mockRejectedValueOnce(UNAUTHORIZED);
  await h.controller.refreshAccount();
  expect(h.controller.getSnapshot()).toMatchObject({
    profile: null,
    protectionRequested: connected,
  });
  return h;
}

const STATES: [string, () => Promise<Harness>][] = [
  ["never signed in", () => Promise.resolve(createHarness())],
  ["session over", () => sessionOver(false)],
  ["session over, still blocked", () => sessionOver(true)],
  ["signed in", () => signedIn(false)],
  ["connected", () => signedIn(true)],
];

describe("a write which the browser refuses", () => {
  const COMMANDS: [string, (h: Harness) => Promise<unknown>][] = [
    ["security settings", (h) => h.controller.updateSecurityPreferences(false, true)],
    ["disconnection", (h) => h.controller.disconnect()],
    ["closure of the account", (h) => h.controller.logout()],
  ];

  /** Every write of every state, refused once, then with those which follow it. */
  async function eachRefusal(
    run: (prepared: Harness, refuse: (h: Harness) => void) => Promise<Harness>,
  ): Promise<{ refusals: number; stuck: string[] }> {
    const stuck: string[] = [];
    let refusals = 0;
    for (const [state, prepare] of STATES)
      for (const lasting of [false, true])
        for (let rank = 0; ; rank += 1) {
          const refusal: { storage: ReturnType<typeof refuseWrite> | null } = { storage: null };
          const h = await run(await prepare(), (target) => {
            refusal.storage = refuseWrite(target, rank, lasting);
          });
          const storage = refusal.storage!;
          if (!storage.reached()) break;
          refusals += 1;
          storage.accept();
          const { error } = h.controller.getSnapshot();
          if (!(await recovers(h))) stuck.push(`${state}, ${storage.refused()}: ${String(error)}`);
        }
    return { refusals, stuck };
  }

  it.each(COMMANDS)("leaves the account usable or a sign-in: %s", async (_name, command) => {
    const { refusals, stuck } = await eachRefusal(async (h, refuse) => {
      await h.controller.initialize();
      refuse(h);
      await command(h).catch(() => undefined);
      return h;
    });
    expect(refusals).toBeGreaterThan(5);
    expect(stuck).toEqual([]);
  });

  it("leaves the account usable or a sign-in: start-up", async () => {
    const { refusals, stuck } = await eachRefusal(async (earlier, refuse) => {
      const h = createHarness({
        persisted: structuredClone(earlier.storage.persisted),
        transient: structuredClone(earlier.storage.transient),
        ...(earlier.securityStorage.state
          ? { security: structuredClone(earlier.securityStorage.state) }
          : {}),
      });
      h.identity.deviceId = "browser-device-1";
      h.proxy.active = earlier.proxy.active;
      h.proxy.blockingRoute = earlier.proxy.blockingRoute;
      h.safety.status = structuredClone(earlier.safety.status);
      refuse(h);
      await h.controller.initialize().catch(() => undefined);
      await h.controller.startupConnectionSettled();
      return h;
    });
    expect(refusals).toBeGreaterThan(5);
    expect(stuck).toEqual([]);
  });
});
