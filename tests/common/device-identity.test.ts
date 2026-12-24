// SPDX-License-Identifier: MPL-2.0

import {
  buildDeviceProofPayload,
  exportPublicKeySpkiBase64,
  generateDeviceKeyPair,
  IndexedDbDeviceIdentityService,
  signDeviceProof,
} from "../../src/core/device/device-identity";
import { NOW } from "./helpers";

describe("browser device identity", () => {
  it("generates a non-exportable P-256 private key and an exportable SPKI public key", async () => {
    const pair = await generateDeviceKeyPair();
    expect(pair.privateKey.extractable).toBe(false);
    expect(pair.privateKey.algorithm).toMatchObject({ name: "ECDSA", namedCurve: "P-256" });
    await expect(crypto.subtle.exportKey("pkcs8", pair.privateKey)).rejects.toThrow();
    const spki = await crypto.subtle.exportKey("spki", pair.publicKey);
    expect(spki.byteLength).toBeGreaterThan(80);
    const encoded = await exportPublicKeySpkiBase64(pair.publicKey);
    expect(encoded).toMatch(/^[A-Za-z0-9+/]+={0,2}$/u);
    expect(Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0))).toHaveLength(
      spki.byteLength,
    );
  });

  it("signs the exact proof payload as a 64-byte raw ECDSA signature", async () => {
    const pair = await generateDeviceKeyPair();
    const proof = await signDeviceProof(pair.privateKey, "device-1", "frankfurt-01", NOW);
    expect(proof.deviceTimestamp).toBe(Math.floor(NOW / 1_000));
    expect(proof.deviceNonce).toMatch(/^[A-Za-z0-9_-]+$/u);
    expect(decodeBase64Url(proof.deviceNonce)).toHaveLength(24);
    const signature = decodeBase64Url(proof.deviceSignature);
    expect(signature).toHaveLength(64);
    const payload = new TextEncoder().encode(
      buildDeviceProofPayload(
        proof.deviceId,
        "frankfurt-01",
        proof.deviceTimestamp,
        proof.deviceNonce,
      ),
    );
    await expect(
      crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        pair.publicKey,
        new Uint8Array(signature).buffer,
        new Uint8Array(payload).buffer,
      ),
    ).resolves.toBe(true);
  });
});

describe("device recovery with a slow IndexedDB reopen", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function database(initial?: unknown) {
    let record = initial;
    const put = vi.fn((value: unknown) => {
      record = value;
    });
    return {
      put,
      close: vi.fn(),
      onversionchange: () => undefined,
      onclose: () => undefined,
      transaction: vi.fn(() => {
        const transaction = {
          oncomplete: () => undefined,
          objectStore: () => ({
            get: () => {
              const request = { result: record, onsuccess: () => undefined };
              queueMicrotask(() => {
                request.onsuccess();
                transaction.oncomplete();
              });
              return request;
            },
            put,
          }),
        };
        return transaction;
      }),
    };
  }

  it("uses the enrolled replacement for the first proof after quota even if a reopen would stall", async () => {
    const db = database({
      ...(await generateDeviceKeyPair()),
      keyId: "replacement",
      deviceId: null,
      recovery: { pending: true, exhausted: false },
    });
    let stall = false;
    const open = vi.fn(() => {
      const request = { result: db, onsuccess: () => undefined };
      if (!stall) queueMicrotask(() => request.onsuccess());
      return request;
    });
    vi.stubGlobal("indexedDB", { open });
    const service = new IndexedDbDeviceIdentityService();
    try {
      const key = await service.getPublicKeySpkiBase64("owner");
      await service.setDeviceId("owner", "new-device", key);
      // The server accepted the replacement. Firefox can delay a new open
      // long enough to lose the proof before the session request is sent.
      stall = true;
      const proof = await service.createProof("owner", "new-device", "frankfurt-01", NOW);
      expect(proof.deviceId).toBe("new-device");
      expect(await service.getDeviceId("owner")).toBe("new-device");
      expect(await service.getRecovery("owner")).toEqual({ pending: true, exhausted: false });
      await service.completeRecovery("owner", "new-device");
      expect((await service.getRecovery("owner")).pending).toBe(false);
      expect(open).toHaveBeenCalledOnce();
      expect(db.transaction.mock.calls.length).toBeGreaterThan(1);
    } finally {
      db.onversionchange();
    }
  });

  it("OK C4 confirming a device writes nothing when no recovery is in progress", async () => {
    const db = database({
      ...(await generateDeviceKeyPair()),
      keyId: "enrolled",
      deviceId: "browser-device-1",
    });
    vi.stubGlobal("indexedDB", {
      open: () => {
        const request = { result: db, onsuccess: () => undefined };
        queueMicrotask(() => request.onsuccess());
        return request;
      },
    });
    const service = new IndexedDbDeviceIdentityService();
    try {
      // Every authorization confirms its device: a full disk must not refuse them all.
      await service.completeRecovery("owner", "browser-device-1");
      expect(db.put).not.toHaveBeenCalled();
      expect(await service.getDeviceId("owner")).toBe("browser-device-1");
    } finally {
      db.onversionchange();
    }
  });

  it("keeps the connection which a slow disk opens late, and waits for it only once", async () => {
    vi.resetModules();
    const { IndexedDbDeviceIdentityService: Service } =
      await import("../../src/core/device/device-identity");
    vi.useFakeTimers();
    const slow = { result: database(), onsuccess: () => undefined };
    const later = { result: database(), onsuccess: () => undefined };
    const open = vi.fn().mockReturnValueOnce(slow).mockReturnValueOnce(later);
    vi.stubGlobal("indexedDB", { open });
    const service = new Service();
    try {
      const opened = vi.fn();
      void service.opened().then(opened);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(opened).not.toHaveBeenCalled();
      slow.onsuccess();
      await vi.advanceTimersByTimeAsync(0);
      expect(opened).toHaveBeenCalledOnce();
      expect(await service.getRecovery("owner")).toEqual({ pending: false, exhausted: false });
      expect(open).toHaveBeenCalledOnce();
      // The browser closes it: a connection which stands is not held for a second long wait.
      slow.result.onversionchange();
      await service.opened();
      expect(open).toHaveBeenCalledOnce();
      const failed = expect(service.getRecovery("owner")).rejects.toThrow("native_read_timeout");
      await vi.advanceTimersByTimeAsync(1_000);
      await failed;
    } finally {
      slow.result.onversionchange();
    }
  });

  it("closes a late first open without replacing the connection that recovered", async () => {
    vi.useFakeTimers();
    const late = { result: database(), onsuccess: () => undefined };
    const current = { result: database(), onsuccess: () => undefined };
    const open = vi.fn().mockReturnValueOnce(late).mockReturnValueOnce(current);
    vi.stubGlobal("indexedDB", { open });
    const service = new IndexedDbDeviceIdentityService();
    try {
      const failed = expect(service.getRecovery("owner")).rejects.toThrow("native_read_timeout");
      await vi.advanceTimersByTimeAsync(1_000);
      await failed;
      const retry = service.getRecovery("owner");
      await vi.advanceTimersByTimeAsync(0);
      current.onsuccess();
      await retry;
      late.onsuccess();
      await service.getRecovery("owner");
      expect(late.result.close).toHaveBeenCalledOnce();
      expect(late.result.transaction).not.toHaveBeenCalled();
      expect(current.result.transaction).toHaveBeenCalledTimes(2);
      expect(open).toHaveBeenCalledTimes(2);
    } finally {
      current.result.onversionchange();
    }
  });

  it.each(["onclose", "onversionchange"] as const)(
    "reopens after %s and ignores a late close",
    async (event) => {
      const first = database();
      const second = database();
      const pending = [first, second];
      const open = vi.fn(() => {
        const request = { result: pending.shift() ?? database(), onsuccess: () => undefined };
        queueMicrotask(() => request.onsuccess());
        return request;
      });
      vi.stubGlobal("indexedDB", { open });
      const service = new IndexedDbDeviceIdentityService();
      try {
        await service.getRecovery("owner");
        first[event]();
        expect(first.close).toHaveBeenCalledTimes(event === "onversionchange" ? 1 : 0);
        await service.getRecovery("owner");
        first.onclose();
        await service.getRecovery("owner");
        expect(open).toHaveBeenCalledTimes(2);
        expect(second.transaction).toHaveBeenCalledTimes(2);
      } finally {
        second.onversionchange();
      }
    },
  );
});

function decodeBase64Url(value: string): Uint8Array {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
  return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
}
