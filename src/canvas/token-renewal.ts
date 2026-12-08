import { createHash, randomUUID } from "node:crypto";

const DAY = 86_400_000;
export const CANVAS_RENEWAL_STATE = "CANVAS_TOKEN_RENEWAL_STATE";
export const CANVAS_RENEWAL_ENABLED = "CANVAS_TOKEN_AUTO_RENEW";
export const CANVAS_PENDING_TOKEN = "CANVAS_API_TOKEN_PENDING";
export const CANVAS_PREVIOUS_TOKEN = "CANVAS_API_TOKEN_PREVIOUS";

export type RenewalPhase =
  | "checking"
  | "creating"
  | "pending"
  | "ready"
  | "error"
  | "blocked"
  | "uncertain";
export interface RenewalState {
  phase: RenewalPhase;
  operation: string;
  fingerprint: string;
  origin: string;
  startedAt: string;
  purpose: string;
  userId?: string;
  tokenId?: string;
  expiresAt?: string;
  renewedAt?: string;
  error?: string;
}

export interface RenewalSnapshot {
  enabled: boolean;
  origin: string;
  token: string;
  rawState: string | null;
  pendingToken: string | null;
}

export interface RenewalStore {
  read(): Promise<RenewalSnapshot>;
  compareAndSet(before: string | null, after: RenewalState): Promise<boolean>;
  savePending(
    before: string,
    after: RenewalState,
    token: string,
  ): Promise<boolean>;
  promote(before: string, after: RenewalState, token: string): Promise<boolean>;
}

export interface RenewalResult {
  status:
    | "off"
    | "not-configured"
    | "ready"
    | "renewed"
    | "busy"
    | "error"
    | "blocked"
    | "uncertain";
  message: string;
  expiresAt?: string;
  renewedAt?: string;
  purpose?: string;
}

export function credentialFingerprint(origin: string, token: string): string {
  return createHash("sha256").update(`${origin}\n${token}`).digest("hex");
}

export function parseRenewalState(raw: string | null): RenewalState | null {
  if (!raw) return null;
  try {
    const state = JSON.parse(raw) as RenewalState;
    if (
      ![
        "checking",
        "creating",
        "pending",
        "ready",
        "error",
        "blocked",
        "uncertain",
      ].includes(state.phase) ||
      !state.operation ||
      !state.fingerprint ||
      !state.origin ||
      !state.purpose ||
      !Number.isFinite(Date.parse(state.startedAt))
    )
      return null;
    return state;
  } catch {
    return null;
  }
}

// Never include response bodies, headers or underlying fetch errors in errors.
class TokenRequestError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

export class CanvasTokenApi {
  constructor(
    private readonly origin: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async request(
    path: string,
    token: string,
    options: RequestInit = {},
  ) {
    let response: Response;
    try {
      response = await this.fetchImpl(new URL(path, this.origin), {
        ...options,
        redirect: "manual",
        signal: AbortSignal.timeout(20_000),
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
          ...options.headers,
        },
      });
    } catch {
      throw new TokenRequestError(
        "Canvas network request failed or timed out.",
      );
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new TokenRequestError(
        `Canvas refused the request (HTTP ${response.status}).`,
      );
    }
    try {
      return (await response.json()) as Record<string, unknown>;
    } catch {
      throw new TokenRequestError("Canvas returned an unreadable response.");
    }
  }

  async user(token: string): Promise<string> {
    const data = await this.request("/api/v1/users/self/profile", token);
    if (!(
      (typeof data.id === "number" &&
        Number.isSafeInteger(data.id) &&
        data.id > 0) ||
      (typeof data.id === "string" && /^\d+$/.test(data.id))
    ))
      throw new TokenRequestError("Canvas did not confirm the account.");
    return String(data.id);
  }

  async validate(token: string, userId: string): Promise<void> {
    if ((await this.user(token)) !== userId)
      throw new TokenRequestError(
        "The replacement belongs to a different Canvas account.",
      );
    // Verify a core NUSHelper read permission as well as authentication.
    const courses = await this.request(
      "/api/v1/courses?enrollment_state=active&per_page=1",
      token,
    );
    if (!Array.isArray(courses))
      throw new TokenRequestError(
        "The replacement could not read Canvas courses.",
      );
  }

  async create(
    token: string,
    userId: string,
    purpose: string,
    expiresAt: string,
  ) {
    const data = await this.request(
      `/api/v1/users/${encodeURIComponent(userId)}/tokens`,
      token,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          "token[purpose]": purpose,
          "token[expires_at]": expiresAt,
        }),
      },
    );
    // Canvas's implementation calls this visible_token; published docs use token.
    const value =
      typeof data.visible_token === "string" ? data.visible_token : data.token;
    const id = data.id;
    if (
      typeof value !== "string" ||
      !value ||
      value === token ||
      value.endsWith("...") ||
      !(
        (typeof id === "number" && Number.isSafeInteger(id) && id > 0) ||
        (typeof id === "string" && /^\d+$/.test(id))
      ) ||
      String(data.user_id) !== userId ||
      typeof data.expires_at !== "string" ||
      !Number.isFinite(Date.parse(data.expires_at)) ||
      (data.workflow_state !== undefined && data.workflow_state !== "active")
    )
      throw new TokenRequestError(
        "Canvas created a token but returned unexpected credential metadata. Review the renewal purpose in Canvas Settings.",
      );
    return { token: value, id: String(id), expiresAt: data.expires_at };
  }
}

export function renewalStatus(snapshot: RenewalSnapshot): RenewalResult {
  if (!snapshot.enabled)
    return { status: "off", message: "Automatic Canvas token renewal is off." };
  if (!snapshot.token || !snapshot.origin)
    return {
      status: "not-configured",
      message: "Add a working Canvas token and address first.",
    };
  const state = parseRenewalState(snapshot.rawState);
  if (!state)
    return {
      status: snapshot.rawState ? "blocked" : "ready",
      message: snapshot.rawState
        ? "Renewal state needs review; no new token will be created."
        : "Automatic renewal is enabled. The next check creates and validates a 30-day token.",
    };
  const same =
    state.fingerprint ===
    credentialFingerprint(snapshot.origin, snapshot.token);
  if (!same)
    return {
      status: "ready",
      message:
        "The Canvas credential changed. Its replacement will be checked on the next run.",
    };
  return {
    status:
      state.phase === "creating" ||
      state.phase === "checking" ||
      state.phase === "pending"
        ? "busy"
        : state.phase,
    message:
      state.error ??
      (state.phase === "ready"
        ? "Managed token saved. Renewal is checked daily and starts seven days before expiry."
        : "Renewal is in progress."),
    expiresAt: state.expiresAt,
    renewedAt: state.renewedAt,
    purpose: state.purpose,
  };
}

export async function renewCanvasToken(
  store: RenewalStore,
  options: { now?: () => Date; fetchImpl?: typeof fetch } = {},
): Promise<RenewalResult> {
  const snapshot = await store.read();
  if (!snapshot.enabled || !snapshot.origin || !snapshot.token)
    return renewalStatus(snapshot);
  // This rollout is intentionally limited to NUS; never follow redirects.
  if (snapshot.origin !== "https://canvas.nus.edu.sg")
    return {
      status: "blocked",
      message: "Automatic token renewal currently supports NUS Canvas only.",
    };
  const now = options.now?.() ?? new Date();
  const fingerprint = credentialFingerprint(snapshot.origin, snapshot.token);
  let state = parseRenewalState(snapshot.rawState);
  if (snapshot.rawState && !state) return renewalStatus(snapshot);
  const same = state?.fingerprint === fingerprint;
  if (
    same &&
    state?.phase === "ready" &&
    state.expiresAt &&
    Date.parse(state.expiresAt) > now.getTime() + 7 * DAY
  )
    return renewalStatus(snapshot);
  if (same && state && ["blocked", "uncertain"].includes(state.phase))
    return renewalStatus(snapshot);
  if (state && ["creating", "checking"].includes(state.phase)) {
    if (now.getTime() - Date.parse(state.startedAt) < 5 * 60_000)
      return { status: "busy", message: "A renewal check is already running." };
    if (same && state.phase === "creating") {
      const uncertain = {
        ...state,
        phase: "uncertain" as const,
        error:
          "A previous creation may have completed. Automatic creation is paused; review this renewal purpose in Canvas Settings before supplying a fresh token.",
      };
      await store.compareAndSet(snapshot.rawState, uncertain);
      return {
        status: "uncertain",
        message: uncertain.error,
        purpose: state.purpose,
      };
    }
  }
  const api = new CanvasTokenApi(snapshot.origin, options.fetchImpl);
  let pending =
    same && state?.phase === "pending" ? snapshot.pendingToken : null;
  let raw = snapshot.rawState;
  if (!pending) {
    if (same && state?.phase === "pending")
      return {
        status: "blocked",
        message:
          "A pending renewal credential cannot be decrypted. Restore the bot encryption key or supply a fresh Canvas token.",
      };
    const operation = randomUUID();
    state = {
      phase: "checking",
      operation,
      fingerprint,
      origin: snapshot.origin,
      startedAt: now.toISOString(),
      purpose: `NUSHelper automatic renewal ${operation}`,
    };
    if (!(await store.compareAndSet(raw, state)))
      return {
        status: "busy",
        message: "Another renewal check won the claim.",
      };
    raw = JSON.stringify(state);
    try {
      state.userId = await api.user(snapshot.token);
    } catch (error) {
      const failed = {
        ...state,
        phase: "error" as const,
        error:
          error instanceof TokenRequestError
            ? error.reason
            : "Canvas authentication could not be checked.",
      };
      await store.compareAndSet(raw, failed);
      return { status: "error", message: failed.error };
    }
    state = { ...state, phase: "creating" };
    if (!(await store.compareAndSet(raw, state)))
      return {
        status: "busy",
        message: "The renewal claim changed; no token was created.",
      };
    raw = JSON.stringify(state);
    try {
      // Exactly one POST for this durable operation. A timeout never replays it.
      const created = await api.create(
        snapshot.token,
        state.userId!,
        state.purpose,
        new Date(
          Math.floor(now.getTime() / 1000) * 1000 + 30 * DAY,
        ).toISOString(),
      );
      pending = created.token;
      const next = {
        ...state,
        phase: "pending" as const,
        tokenId: created.id,
        expiresAt: created.expiresAt,
      };
      if (!(await store.savePending(raw, next, pending)))
        return {
          status: "uncertain",
          message:
            "A token was created but its encrypted save could not be confirmed. No automatic creation retry will occur.",
          purpose: state.purpose,
        };
      state = next;
      raw = JSON.stringify(state);
    } catch (error) {
      const failed = {
        ...state,
        phase: "uncertain" as const,
        error:
          error instanceof TokenRequestError
            ? error.reason
            : "Token creation or encrypted storage could not be confirmed.",
      };
      await store.compareAndSet(raw, failed);
      return {
        status: "uncertain",
        message: failed.error,
        purpose: state.purpose,
      };
    }
  }
  if (!state || !raw || !pending || !state.userId || !state.expiresAt)
    return {
      status: "blocked",
      message: "Pending renewal metadata is incomplete.",
    };
  const expiration = Date.parse(state.expiresAt);
  if (
    expiration <= now.getTime() + 2 * DAY ||
    expiration > now.getTime() + 30 * DAY + 60_000
  ) {
    const blocked = {
      ...state,
      phase: "blocked" as const,
      error:
        "Canvas did not grant a usable 30-day expiry window. The existing credential remains active.",
    };
    await store.compareAndSet(raw, blocked);
    return {
      status: "blocked",
      message: blocked.error,
      purpose: state.purpose,
    };
  }
  try {
    await api.validate(pending, state.userId);
  } catch (error) {
    // The encrypted pending credential is retained: retry validation, not creation.
    const message =
      error instanceof TokenRequestError
        ? error.reason
        : "Replacement validation failed. The existing credential remains active.";
    await store.compareAndSet(raw, { ...state, error: message });
    return { status: "error", message, purpose: state.purpose };
  }
  const ready = {
    ...state,
    phase: "ready" as const,
    fingerprint: credentialFingerprint(snapshot.origin, pending),
    renewedAt: (options.now?.() ?? new Date()).toISOString(),
    error: undefined,
  };
  if (!(await store.promote(raw, ready, pending)))
    return {
      status: "blocked",
      message:
        "The active Canvas credential changed during renewal. It was not overwritten.",
      purpose: state.purpose,
    };
  return {
    status: "renewed",
    message:
      "A validated replacement was saved encrypted. Previous tokens were not revoked.",
    expiresAt: state.expiresAt,
    renewedAt: ready.renewedAt,
  };
}
