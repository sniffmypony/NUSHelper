import { describe, expect, it, vi } from "vitest";
import { decryptSecret, encryptSecret } from "../src/settings/crypto.js";
import {
  API,
  DAY,
  expiry,
  fingerprint,
  type Metadata,
  type Operation,
  type PortalClient,
  type ReplacementStore,
  type Snapshot,
} from "../src/soclaas/model.js";
import { createReplacement } from "../src/soclaas/replacement.js";

const ORIGINAL = "fixture-original-production-key";
const CANDIDATE = "fixture-candidate-key-5678";
const TOKEN = "fixture-encryption-token";
const START = Date.parse("2027-01-01T00:00:00Z");

class MemoryStore implements ReplacementStore {
  active = { key: ORIGINAL, baseURL: API, models: ["main", "fallback"] };
  rawOperation: string | null = null;
  rawMetadata: string | null = null;
  async read(): Promise<Snapshot> {
    return {
      active: { ...this.active, models: [...this.active.models] },
      rawOperation: this.rawOperation,
      operation: this.rawOperation
        ? (JSON.parse(this.rawOperation) as Operation)
        : null,
      rawMetadata: this.rawMetadata,
      metadata: this.rawMetadata
        ? (JSON.parse(this.rawMetadata) as Metadata)
        : null,
    };
  }
  async casOperation(before: string | null, after: Operation) {
    if (before !== this.rawOperation) return false;
    this.rawOperation = JSON.stringify(after);
    return true;
  }
  async casMetadata(before: string | null, after: Metadata, expected: string) {
    if (before !== this.rawMetadata || fingerprint(this.active) !== expected)
      return false;
    this.rawMetadata = JSON.stringify(after);
    return true;
  }
  async promote(
    before: string,
    after: Operation,
    expected: string,
    key: string,
    metadata: Metadata,
  ) {
    if (
      before !== this.rawOperation ||
      expected !== fingerprint(this.active) ||
      JSON.stringify(after.validatedModels) !==
        JSON.stringify(this.active.models)
    )
      return false;
    this.active.key = key;
    this.rawOperation = JSON.stringify(after);
    this.rawMetadata = JSON.stringify(metadata);
    return true;
  }
  async restore(
    before: string,
    expected: string,
    key: string,
    metadata: Metadata,
    models: string[],
  ) {
    if (
      before !== this.rawMetadata ||
      expected !== fingerprint(this.active) ||
      JSON.stringify(models) !== JSON.stringify(this.active.models)
    )
      return false;
    this.active.key = key;
    this.rawMetadata = JSON.stringify(metadata);
    if (this.rawOperation)
      this.rawOperation = JSON.stringify({
        ...JSON.parse(this.rawOperation),
        phase: "rolled-back",
      });
    return true;
  }
}

function fixture(enabled = true) {
  let time = START;
  const store = new MemoryStore();
  const client = {
    start: vi.fn<PortalClient["start"]>(async () => ({
      token: "fixture-private-claim-token",
      code: "fixture-code",
      url: "https://soclaas-portal.comp.nus.edu.sg/client-setup",
      expiresIn: 300,
      intervalMs: 5000,
    })),
    claim: vi.fn<PortalClient["claim"]>(async () => ({
      status: "claimed",
      key: CANDIDATE,
    })),
    validate: vi.fn<PortalClient["validate"]>(async () => ({
      count: 29,
      missing: [],
    })),
    revoke: vi.fn<PortalClient["revoke"]>(async () => {}),
    revoked: vi.fn<PortalClient["revoked"]>(async () => true),
  };
  const changed = vi.fn(async () => {});
  const service = createReplacement({
    store,
    client,
    changed,
    seal: (v) => encryptSecret(v, TOKEN),
    open: (v) => decryptSecret(v, TOKEN),
    enabled: () => enabled,
    now: () => time,
    id: () => "fixture-id",
  });
  const advance = (ms = 5000) => {
    time += ms;
  };
  const stage = async () => {
    await service.start();
    advance();
    await service.check();
  };
  const ready = async () => {
    await stage();
    await service.confirmExpiry("candidate", "2027-01-02T00:00:00Z", "1592");
  };
  return { store, client, changed, service, advance, stage, ready };
}

describe("browser-approved SoCLaaS replacement (fixtures only)", () => {
  it("encrypts pairing and candidate state, hides fresh-only approval details, and never switches while staging", async () => {
    const { service, store, advance, client } = fixture();
    await service.start();
    expect(store.rawOperation).not.toContain("fixture-private-claim-token");
    expect(store.rawOperation).not.toContain("fixture-code");
    expect((await service.status()).approval).toBeUndefined();
    expect((await service.status(true)).approval?.code).toBe("fixture-code");
    advance();
    await service.check();
    const status = await service.status(true);
    expect(status).toMatchObject({
      phase: "staged",
      candidate: { lastFour: "5678", modelCount: 29 },
    });
    expect(JSON.stringify(status)).not.toContain(CANDIDATE);
    expect(store.rawOperation).not.toContain(CANDIDATE);
    expect(store.active.key).toBe(ORIGINAL);
    expect(client.revoke).not.toHaveBeenCalled();
    await expect(service.activate("fixture-id")).rejects.toThrow(
      "confirmed future expiry",
    );
  });

  it("activates only after validation and explicit confirmation, then validates encrypted rollback", async () => {
    const { service, store, client, changed, ready } = fixture();
    await service.confirmExpiry("active", "2027-01-20T00:00:00Z", "133");
    await ready();
    expect(store.active.key).toBe(ORIGINAL);
    await service.activate("fixture-id");
    expect(store.active.key).toBe(CANDIDATE);
    expect(store.rawMetadata).not.toContain(ORIGINAL);
    expect(store.rawOperation).not.toContain(CANDIDATE);
    expect((await service.status()).canRollback).toBe(true);
    expect(client.validate).toHaveBeenLastCalledWith(CANDIDATE, [
      "main",
      "fallback",
    ]);
    await service.rollback();
    expect(store.active.key).toBe(ORIGINAL);
    expect((await service.status()).active).toMatchObject({
      keyId: "133",
      expiresAt: "2027-01-20T00:00:00.000Z",
    });
    expect(changed).toHaveBeenCalledTimes(2);
    expect(client.revoke).not.toHaveBeenCalled();
  });

  it("allows only one start and one claim across racing requests", async () => {
    const { service, client, advance } = fixture();
    await Promise.allSettled([service.start(), service.start()]);
    expect(client.start).toHaveBeenCalledOnce();
    advance();
    await Promise.all([
      service.check(),
      service.check(),
      service.monitor(async () => {}),
    ]);
    expect(client.claim).toHaveBeenCalledOnce();
  });

  it("honours provider pending intervals and slowdown without reissuing", async () => {
    const { service, client, advance } = fixture();
    client.claim
      .mockResolvedValueOnce({ status: "pending" })
      .mockResolvedValueOnce({ status: "slow-down" });
    await service.start();
    await service.check();
    expect(client.claim).not.toHaveBeenCalled();
    advance();
    await service.check();
    await service.check();
    expect(client.claim).toHaveBeenCalledTimes(1);
    advance();
    await service.check();
    advance();
    await service.check();
    expect(client.claim).toHaveBeenCalledTimes(2);
    advance();
    await service.check();
    expect(client.claim).toHaveBeenCalledTimes(3);
    expect(client.start).toHaveBeenCalledOnce();
  });

  it.each(["start", "claim"] as const)(
    "never retries an uncertain %s, even after a lease expires",
    async (action) => {
      const { service, client, advance, store } = fixture();
      client[action].mockRejectedValueOnce(
        new Error("fixture-sensitive-provider-body"),
      );
      await service.start();
      if (action === "claim") {
        advance();
        await service.check();
      }
      if (action === "start")
        await expect(service.resolve("fixture-id")).rejects.toThrow("cooldown");
      advance(65 * 60_000);
      await service.check();
      await service.monitor(async () => {});
      expect((await service.status()).phase).toBe("uncertain");
      await expect(service.start()).rejects.toThrow("existing replacement");
      expect(client[action]).toHaveBeenCalledOnce();
      expect(store.rawOperation).not.toContain("fixture-sensitive");
      await service.resolve("fixture-id");
      expect((await service.status()).phase).toBe("discarded");
    },
  );

  it("marks an interrupted claim uncertain rather than repeating it, and requires portal review after expiry", async () => {
    const { service, store, advance, client } = fixture();
    await service.start();
    const snapshot = await store.read();
    await store.casOperation(snapshot.rawOperation, {
      ...snapshot.operation!,
      phase: "claiming",
      leaseUntil: START + 30_000,
    });
    advance(31_000);
    await service.check();
    expect((await service.status()).phase).toBe("uncertain");
    expect(client.claim).not.toHaveBeenCalled();
    await expect(service.resolve("fixture-id")).rejects.toThrow("deadline");
    advance(300_000);
    await service.resolve("fixture-id");
  });

  it("cannot bypass an expired pairing review by rolling back an earlier activation", async () => {
    const f = fixture();
    await f.ready();
    await f.service.activate("fixture-id");
    await f.service.start();
    f.advance(310_000);
    await f.service.check();
    expect((await f.service.status()).phase).toBe("expired");
    expect((await f.service.status()).canRollback).toBe(false);
    await expect(f.service.rollback()).rejects.toThrow("reconcile");
    expect((await f.store.read()).operation?.phase).toBe("expired");
    await f.service.resolve("fixture-id");
    await f.service.rollback();
    expect(f.store.active.key).toBe(ORIGINAL);
  });

  it("preserves a captured candidate when validation fails and retries only that harmless validation", async () => {
    const { service, client, stage, store } = fixture();
    client.validate.mockRejectedValueOnce(new Error("fixture-secret-error"));
    await stage();
    expect((await store.read()).operation?.candidate).toBeTruthy();
    await service.monitor(async () => {});
    expect(client.validate).toHaveBeenCalledTimes(1);
    await service.check();
    expect(client.validate).toHaveBeenCalledTimes(2);
    expect(client.claim).toHaveBeenCalledOnce();
    expect(store.active.key).toBe(ORIGINAL);
  });

  it("requires configured model visibility and rejects a manual key change during activation", async () => {
    const { service, client, stage, store } = fixture();
    client.validate.mockResolvedValue({ count: 2, missing: ["fallback"] });
    await stage();
    await service.confirmExpiry("candidate", "2027-01-02T00:00:00Z");
    await expect(service.activate("fixture-id")).rejects.toThrow("ready");
    client.validate.mockResolvedValue({ count: 29, missing: [] });
    await service.check();
    client.validate.mockImplementationOnce(async () => {
      store.active.key = "fixture-concurrent-manual-key";
      return { count: 29, missing: [] };
    });
    await expect(service.activate("fixture-id")).rejects.toThrow("changed");
    expect(store.active.key).toBe("fixture-concurrent-manual-key");
  });

  it("rejects concurrent model changes and reports a saved-but-not-loaded runtime without retrying activation", async () => {
    const f = fixture();
    await f.ready();
    f.client.validate.mockImplementationOnce(async () => {
      f.store.active.models = ["new-model"];
      return { count: 29, missing: [] };
    });
    await expect(f.service.activate("fixture-id")).rejects.toThrow("changed");
    expect(f.store.active.key).toBe(ORIGINAL);
    f.store.active.models = ["main", "fallback"];
    f.changed.mockRejectedValueOnce(new Error("reload failed"));
    await f.service.activate("fixture-id");
    expect(f.store.active.key).toBe(CANDIDATE);
    expect((await f.service.status()).message).toContain(
      "runtime verification is pending",
    );
    await expect(f.service.activate("fixture-id")).rejects.toThrow("not ready");
    f.changed.mockResolvedValue(undefined);
    await f.service.check();
    expect((await f.service.status()).message).not.toContain(
      "verification is pending",
    );
  });

  it("rejects expiry reached during final validation", async () => {
    const f = fixture();
    await f.ready();
    f.client.validate.mockImplementationOnce(async () => {
      f.advance(DAY);
      return { count: 29, missing: [] };
    });
    await expect(f.service.activate("fixture-id")).rejects.toThrow(
      "expired during validation",
    );
    expect(f.store.active.key).toBe(ORIGINAL);
  });

  it("does not contact the portal when encrypted state cannot be read", async () => {
    const f = fixture();
    await f.service.start();
    const snapshot = await f.store.read();
    await f.store.casOperation(snapshot.rawOperation, {
      ...snapshot.operation!,
      grant: "corrupt-fixture-ciphertext",
    });
    f.advance();
    await expect(f.service.check()).rejects.toThrow("cannot be read");
    expect(f.client.claim).not.toHaveBeenCalled();
    expect(f.store.active.key).toBe(ORIGINAL);
    const broken = createReplacement({
      store: new MemoryStore(),
      client: f.client,
      changed: async () => {},
      enabled: () => true,
      seal: () => "corrupt",
      open: () => null,
    });
    await expect(broken.start()).rejects.toThrow("cannot be read");
    expect(f.client.start).toHaveBeenCalledOnce();
  });

  it("cleans up only a distinguishable staged candidate and refuses an active or original credential", async () => {
    const f = fixture();
    await f.ready();
    expect((await f.service.status()).candidate).toMatchObject({
      keyId: "1592",
      expiresAt: "2027-01-02T00:00:00.000Z",
      expirySource: "owner-confirmed",
    });
    f.store.active.key = CANDIDATE;
    await expect(f.service.cleanup("fixture-id")).rejects.toThrow(
      "Cleanup refused",
    );
    f.store.active.key = ORIGINAL;
    await f.service.cleanup("fixture-id");
    expect(f.client.revoke).toHaveBeenCalledExactlyOnceWith(CANDIDATE);
    expect(f.client.revoked).toHaveBeenCalledExactlyOnceWith(CANDIDATE);
    expect((await f.service.status()).phase).toBe("discarded");
    expect((await f.store.read()).operation?.candidate).toBeUndefined();
    expect((await f.store.read()).operation).toMatchObject({
      keyId: "1592",
      candidateExpiry: "2027-01-02T00:00:00.000Z",
      expirySource: "owner-confirmed",
    });
    expect((await f.store.read()).operation?.grant).toBeUndefined();
    expect(f.changed).not.toHaveBeenCalled();
    expect(f.store.active.key).toBe(ORIGINAL);
    await expect(f.service.cleanup("fixture-id")).rejects.toThrow(
      "Only a staged",
    );
  });

  it("does not repeat uncertain revocation or clear its guard while the candidate is valid", async () => {
    const f = fixture();
    await f.ready();
    f.client.revoke.mockRejectedValueOnce(new Error("timeout"));
    await f.service.cleanup("fixture-id");
    f.advance(600_000);
    await f.service.check();
    f.client.revoked.mockResolvedValue(false);
    await expect(f.service.resolve("fixture-id")).rejects.toThrow(
      "still valid",
    );
    await expect(f.service.cleanup("fixture-id")).rejects.toThrow(
      "Only a staged",
    );
    expect(f.client.revoke).toHaveBeenCalledOnce();
    f.client.revoked.mockResolvedValue(true);
    await f.service.resolve("fixture-id");
    expect((await f.store.read()).operation?.candidate).toBeUndefined();
  });

  it("keeps pairing disabled by default and never starts it through monitoring", async () => {
    const { service, client } = fixture(false);
    await expect(service.start()).rejects.toThrow("not enabled");
    await service.monitor(async () => {});
    expect(client.start).not.toHaveBeenCalled();
    expect(client.revoke).not.toHaveBeenCalled();
    expect((await service.status()).active.expiresAt).toBeUndefined();
  });

  it("binds expiry to the actual credential, deduplicates threshold notices, and needs no LLM", async () => {
    const { service, advance, store, client } = fixture();
    const send = vi.fn<(text: string) => Promise<void>>(async () => {});
    await service.confirmExpiry("active", "2027-01-09T00:00:00Z", "133");
    await service.monitor(send);
    expect(send).not.toHaveBeenCalled();
    for (const days of [1, 4, 2, 1]) {
      advance(days * DAY);
      await Promise.all([service.monitor(send), service.monitor(send)]);
      await service.monitor(send);
    }
    expect(send).toHaveBeenCalledTimes(4);
    expect(send.mock.calls.map((c) => c[0])).toEqual(
      expect.arrayContaining([
        expect.stringContaining("7 days"),
        expect.stringContaining("3 days"),
        expect.stringContaining("1 day"),
        expect.stringContaining("has expired"),
      ]),
    );
    store.active.key = "fixture-manual-replacement";
    expect((await service.status()).active.expiresAt).toBeUndefined();
    await service.monitor(send);
    expect(send).toHaveBeenCalledTimes(4);
    expect(client.start).not.toHaveBeenCalled();
    expect(client.validate).not.toHaveBeenCalled();
  });

  it("releases a failed alert for a later retry and preserves expiry alerts after a pairing failure", async () => {
    const { service, client } = fixture();
    await service.confirmExpiry("active", "2027-01-01T12:00:00Z");
    client.start.mockRejectedValueOnce(new Error("unavailable"));
    await service.start();
    const send = vi
      .fn<(_: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error("delivery failed"))
      .mockResolvedValue(undefined);
    await expect(service.monitor(send)).rejects.toThrow("notification");
    await service.monitor(send);
    await service.monitor(send);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("accepts only explicit valid UTC expiry dates", () => {
    expect(expiry("2027-01-02T12:34Z")).toBe("2027-01-02T12:34:00.000Z");
    for (const bad of [
      "tomorrow",
      "2027-01-02T12:34",
      "2027-02-30T00:00Z",
      "2027-01-02T24:00Z",
      "2027-01-02T12:34+08:00",
    ])
      expect(() => expiry(bad)).toThrow("actual portal expiry");
  });
});
