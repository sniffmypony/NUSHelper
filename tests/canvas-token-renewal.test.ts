import { describe, it, expect, vi } from "vitest";
import {
  credentialFingerprint,
  parseRenewalState,
  renewCanvasToken,
  renewalStatus,
  type RenewalSnapshot,
  type RenewalState,
  type RenewalStore,
} from "../src/canvas/token-renewal.js";

const NOW = new Date("2026-12-09T00:00:00Z");
const DAY = 86400000;
const ORIGIN = "https://canvas.nus.edu.sg";
const OLD = "old-fixture-token";
const NEW = "new-fixture-token";

class MemoryStore implements RenewalStore {
  token = OLD;
  pendingToken: string | null = null;
  rawState: string | null = null;
  origin = ORIGIN;
  enabled = true;
  previousToken: string | null = null;
  async read(): Promise<RenewalSnapshot> {
    return {
      token: this.token,
      pendingToken: this.pendingToken,
      rawState: this.rawState,
      origin: this.origin,
      enabled: this.enabled,
    };
  }
  async compareAndSet(before: string | null, after: RenewalState) {
    if (this.rawState !== before) return false;
    this.rawState = JSON.stringify(after);
    return true;
  }
  async savePending(before: string, after: RenewalState, token: string) {
    if (!(await this.compareAndSet(before, after))) return false;
    this.pendingToken = token;
    return true;
  }
  async promote(before: string, after: RenewalState, token: string) {
    const state = parseRenewalState(before);
    if (
      !state ||
      this.rawState !== before ||
      !this.enabled ||
      credentialFingerprint(this.origin, this.token) !== state.fingerprint ||
      this.pendingToken !== token
    )
      return false;
    this.previousToken = this.token;
    this.token = token;
    this.pendingToken = null;
    this.rawState = JSON.stringify(after);
    return true;
  }
}

function setup(
  options: {
    field?: "token" | "visible_token";
    expiresIn?: number;
    createError?: boolean;
    validationError?: boolean;
    profileStatus?: number;
    malformed?: boolean;
  } = {},
) {
  const store = new MemoryStore();
  const calls: Array<{ method: string; path: string }> = [];
  let validationError = !!options.validationError;
  let clock = NOW;
  let createdCount = 0;
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    calls.push({ method, path: url.pathname });
    expect(init?.redirect).toBe("manual");
    if (method === "POST") {
      createdCount += 1;
      if (options.createError) throw new Error(`untrusted error ${OLD}`);
      const form = new URLSearchParams(String(init?.body));
      expect(form.get("token[purpose]")).toMatch(
        /^NUSHelper automatic renewal /,
      );
      expect(Date.parse(form.get("token[expires_at]")!) - clock.getTime()).toBe(
        30 * DAY,
      );
      return Response.json({
        id: 100,
        user_id: 42,
        workflow_state: "active",
        expires_at: new Date(
          clock.getTime() + (options.expiresIn ?? 30 * DAY),
        ).toISOString(),
        ...(!options.malformed
          ? {
              [options.field ?? "visible_token"]:
                createdCount === 1 ? NEW : `${NEW}-${createdCount}`,
            }
          : {}),
      });
    }
    const token = new Headers(init?.headers).get("Authorization")?.slice(7);
    if (token === NEW && validationError)
      throw new Error(`untrusted validation ${NEW}`);
    if (url.pathname.endsWith("/profile"))
      return Response.json(
        { id: 42 },
        { status: token === OLD ? (options.profileStatus ?? 200) : 200 },
      );
    if (url.pathname === "/api/v1/courses") return Response.json([]);
    throw new Error("Unexpected endpoint");
  });
  const run = (now = NOW) => {
    clock = now;
    return renewCanvasToken(store, { now: () => now, fetchImpl });
  };
  return {
    store,
    calls,
    fetchImpl,
    run,
    allowValidation: () => {
      validationError = false;
    },
  };
}

describe("Canvas automatic token renewal", () => {
  it.each(["visible_token", "token"] as const)(
    "validates and promotes the %s response field, preserving the old token",
    async (field) => {
      const { store, calls, run } = setup({ field });
      expect(await run()).toMatchObject({
        status: "renewed",
        expiresAt: new Date(NOW.getTime() + 30 * DAY).toISOString(),
      });
      expect(store.token).toBe(NEW);
      expect(store.previousToken).toBe(OLD);
      expect(store.pendingToken).toBeNull();
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
      expect(
        calls.some((c) => c.method === "DELETE" || c.method === "PUT"),
      ).toBe(false);
      expect(
        calls.filter((c) => c.path === "/api/v1/users/self/profile"),
      ).toHaveLength(2);
    },
  );

  it("does nothing while disabled or outside the NUS origin", async () => {
    const { store, fetchImpl, run } = setup();
    store.enabled = false;
    expect(await run()).toMatchObject({ status: "off" });
    store.enabled = true;
    store.origin = "https://other.example";
    expect(await run()).toMatchObject({ status: "blocked" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("never attempts creation if the existing credential fails", async () => {
    const { store, calls, run } = setup({ profileStatus: 401 });
    expect(await run()).toMatchObject({
      status: "error",
      message: expect.stringContaining("HTTP 401"),
    });
    expect(store.token).toBe(OLD);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("does not create repeatedly after a creation timeout", async () => {
    const { store, calls, run } = setup({ createError: true });
    const first = await run();
    expect(first.status).toBe("uncertain");
    expect(JSON.stringify(first)).not.toContain(OLD);
    expect((await run(new Date(NOW.getTime() + DAY))).status).toBe("uncertain");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(store.token).toBe(OLD);
  });

  it("pauses on unreadable or incomplete creation metadata instead of recreating", async () => {
    const { store, calls, run } = setup({ malformed: true });
    expect((await run()).status).toBe("uncertain");
    await run();
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(store.token).toBe(OLD);
  });

  it("resumes validation of an encrypted pending token without another POST", async () => {
    const { store, calls, run, allowValidation } = setup({
      validationError: true,
    });
    const first = await run();
    expect(first.status).toBe("error");
    expect(JSON.stringify(first)).not.toContain(NEW);
    expect(store.token).toBe(OLD);
    expect(store.pendingToken).toBe(NEW);
    allowValidation();
    expect((await run()).status).toBe("renewed");
    expect(store.token).toBe(NEW);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("does not promote a replacement with an unsafe expiration", async () => {
    const { store, calls, run } = setup({ expiresIn: DAY });
    expect((await run()).status).toBe("blocked");
    expect(store.token).toBe(OLD);
    expect(store.pendingToken).toBe(NEW);
    await run();
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("allows only one creation across concurrent runs", async () => {
    const { calls, run } = setup();
    const results = await Promise.all([run(), run()]);
    expect(results.map((r) => r.status).sort()).toEqual(["busy", "renewed"]);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("does not overwrite a manual key change during validation", async () => {
    const { store, fetchImpl, run } = setup();
    const promote = store.promote.bind(store);
    store.promote = async (...args) => {
      store.token = "manual-fixture-token";
      return promote(...args);
    };
    expect((await run()).status).toBe("blocked");
    expect(store.token).toBe("manual-fixture-token");
    expect(store.pendingToken).toBe(NEW);
    expect(fetchImpl).toHaveBeenCalled();
  });

  it("does not create another token when encrypted storage fails", async () => {
    const { store, calls, run } = setup();
    store.savePending = async () => {
      throw new Error("Storage unavailable");
    };
    expect((await run()).status).toBe("uncertain");
    expect(store.token).toBe(OLD);
    await run();
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("checks daily but waits until seven days remain before creating a successor", async () => {
    const { store, calls, run } = setup();
    await run();
    expect((await run(new Date(NOW.getTime() + 22 * DAY))).status).toBe(
      "ready",
    );
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect((await run(new Date(NOW.getTime() + 23 * DAY))).status).toBe(
      "renewed",
    );
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(2);
    expect(store.previousToken).toBe(NEW);
    expect(parseRenewalState(store.rawState)?.expiresAt).toBe(
      new Date(NOW.getTime() + 53 * DAY).toISOString(),
    );
  });

  it("treats a stale creation marker as uncertain, never as a retryable lease", async () => {
    const { store, fetchImpl, run } = setup();
    store.rawState = JSON.stringify({
      phase: "creating",
      operation: "op",
      purpose: "purpose",
      origin: ORIGIN,
      fingerprint: credentialFingerprint(ORIGIN, OLD),
      startedAt: new Date(NOW.getTime() - 10 * 60_000).toISOString(),
    });
    expect((await run()).status).toBe("uncertain");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns only safe metadata in status", async () => {
    const { store, run } = setup();
    await run();
    const result = renewalStatus(await store.read());
    expect(result.status).toBe("ready");
    expect(JSON.stringify(result)).not.toContain(NEW);
    expect(JSON.stringify(result)).not.toContain(OLD);
    store.rawState = "invalid";
    expect((await run()).status).toBe("blocked");
  });
});
