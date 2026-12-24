import { randomUUID } from "node:crypto";
import {
  API,
  DAY,
  SoclaasError,
  expiry,
  fingerprint,
  isSoclaas,
  type Metadata,
  type Operation,
  type PortalClient,
  type ReplacementStore,
  type Snapshot,
} from "./model.js";

const LEASE = 30_000;
const completed = new Set(["activated", "rolled-back", "discarded"]);
const messages: Record<Operation["phase"], string> = {
  starting: "Starting one browser approval request…",
  pending:
    "Approve the additional key in SoCLaaS and enter its email code there.",
  claiming: "Checking the browser approval…",
  staged:
    "The candidate is encrypted and staged. Check it and confirm its actual portal expiry.",
  validating: "Checking the staged key…",
  ready:
    "The candidate passed model discovery. Activation still needs your confirmation.",
  activated:
    "The replacement was saved. The previous provider key remains valid unless you retire it.",
  "rolled-back":
    "The previous encrypted credential was restored. Retire unused keys deliberately in the portal.",
  cleaning: "Cleaning up only the staged key…",
  discarded:
    "The replacement operation is closed. No staged credential is retained.",
  expired:
    "The pairing request expired. Review the portal before starting again.",
  uncertain:
    "This operation needs review. No start, claim or revocation will be replayed automatically.",
};

export interface ReplacementStatus {
  configured: boolean;
  pairingEnabled: boolean;
  phase: Operation["phase"] | "idle";
  message: string;
  operationId?: string;
  name?: string;
  approval?: { url: string; code: string; expiresAt: string };
  candidate?: {
    lastFour: string;
    expiresAt?: string;
    expirySource?: string;
    keyId?: string;
    validatedAt?: string;
    modelCount?: number;
    missingModels: string[];
  };
  active: {
    lastFour?: string;
    expiresAt?: string;
    source?: string;
    keyId?: string;
    lastCheckedAt?: string;
  };
  canRollback: boolean;
}

export interface ReplacementOptions {
  store: ReplacementStore;
  client: PortalClient;
  seal(value: string): string;
  open(value: string): string | null;
  enabled(): boolean;
  changed(): Promise<void>;
  now?: () => number;
  id?: () => string;
}

export function createReplacement(options: ReplacementOptions) {
  const { store, client } = options;
  const now = options.now ?? Date.now;
  const id = options.id ?? randomUUID;
  const open = (cipher: string) => {
    const value = options.open(cipher);
    if (!value)
      throw new SoclaasError(
        "Encrypted replacement data cannot be read. Review Settings before continuing.",
      );
    return value;
  };
  const configured = (snapshot: Snapshot) =>
    isSoclaas(snapshot.active.baseURL) && Boolean(snapshot.active.key);
  const requireConfigured = (snapshot: Snapshot) => {
    if (!configured(snapshot))
      throw new SoclaasError(
        "Browser replacement supports the canonical SoCLaaS provider only.",
      );
  };
  const failRace = () => {
    throw new SoclaasError(
      "The operation or active credential changed. Reload Settings before continuing.",
    );
  };
  const save = async (before: string | null, operation: Operation) => {
    if (!(await store.casOperation(before, operation))) failRace();
  };
  const uncertain = async (before: Operation, message: string) => {
    await store.casOperation(JSON.stringify(before), {
      ...before,
      phase: "uncertain",
      leaseUntil: undefined,
      error: message,
    });
  };

  async function status(fresh = false): Promise<ReplacementStatus> {
    const snapshot = await store.read();
    const operation = snapshot.operation;
    const metadata =
      snapshot.metadata?.fingerprint === fingerprint(snapshot.active)
        ? snapshot.metadata
        : null;
    const result: ReplacementStatus = {
      configured: configured(snapshot),
      pairingEnabled: options.enabled(),
      phase: operation?.phase ?? "idle",
      message: operation
        ? (operation.error ?? messages[operation.phase])
        : "Prepare a browser-approved replacement when you need one. Activation is a separate step.",
      active: metadata
        ? {
            lastFour: snapshot.active.key.slice(-4),
            expiresAt: metadata.expiresAt,
            source: metadata.source,
            keyId: metadata.keyId,
            ...(metadata.lastCheckedAt
              ? {
                  lastCheckedAt: new Date(metadata.lastCheckedAt).toISOString(),
                }
              : {}),
          }
        : { lastFour: snapshot.active.key.slice(-4) },
      canRollback: Boolean(
        metadata?.previous && (!operation || completed.has(operation.phase)),
      ),
    };
    if (operation) {
      result.operationId = operation.id;
      result.name = operation.name;
      if (
        fresh &&
        operation.phase === "pending" &&
        operation.grant &&
        (operation.expiresAt ?? 0) > now()
      ) {
        const grant = JSON.parse(open(operation.grant)) as {
          url: string;
          code: string;
        };
        // The stored payload was created only after the client's origin check.
        result.approval = {
          url: grant.url,
          code: grant.code,
          expiresAt: new Date(operation.expiresAt!).toISOString(),
        };
      }
      if (operation.candidate && operation.lastFour)
        result.candidate = {
          lastFour: operation.lastFour,
          expiresAt: operation.candidateExpiry,
          expirySource: operation.expirySource,
          keyId: operation.keyId,
          ...(operation.validatedAt
            ? { validatedAt: new Date(operation.validatedAt).toISOString() }
            : {}),
          modelCount: operation.modelCount,
          missingModels: operation.missingModels ?? [],
        };
    }
    return result;
  }

  async function start() {
    const snapshot = await store.read();
    requireConfigured(snapshot);
    if (!options.enabled())
      throw new SoclaasError(
        "Browser replacement is not enabled on this deployment. Its network access must be verified first.",
      );
    if (
      open(options.seal("soclaas-encryption-check")) !==
      "soclaas-encryption-check"
    )
      throw new SoclaasError(
        "Encrypted Settings storage needs review before starting approval.",
      );
    if (
      snapshot.operation &&
      !["activated", "rolled-back", "discarded"].includes(
        snapshot.operation.phase,
      )
    )
      throw new SoclaasError(
        "Finish or review the existing replacement before starting another.",
      );
    const operation: Operation = {
      version: 1,
      id: id(),
      phase: "starting",
      baseline: fingerprint(snapshot.active),
      name: `NUSHelper ${new Date(now()).toISOString().slice(0, 19)} ${id().slice(0, 8)}`,
      startedAt: now(),
      leaseUntil: now() + LEASE,
    };
    await save(snapshot.rawOperation, operation);
    try {
      const grant = await client.start();
      await save(JSON.stringify(operation), {
        ...operation,
        phase: "pending",
        leaseUntil: undefined,
        expiresAt: now() + grant.expiresIn * 1000,
        intervalMs: grant.intervalMs,
        nextPollAt: now() + grant.intervalMs,
        grant: options.seal(
          JSON.stringify({
            token: grant.token,
            code: grant.code,
            url: grant.url,
          }),
        ),
      });
    } catch {
      await uncertain(
        operation,
        "Starting approval was not confirmed. Review the portal; another request will not be created automatically.",
      );
    }
  }

  async function validate(snapshot: Snapshot) {
    const operation = snapshot.operation;
    if (!operation?.candidate)
      throw new SoclaasError("No encrypted candidate is available.");
    const key = open(operation.candidate);
    const candidateFingerprint = fingerprint({
      baseURL: snapshot.active.baseURL,
      key,
    });
    if (
      !configured(snapshot) ||
      operation.baseline !== fingerprint(snapshot.active) ||
      candidateFingerprint === operation.baseline
    )
      throw new SoclaasError(
        "The active credential or provider changed. The candidate was not activated.",
      );
    const checking: Operation = {
      ...operation,
      phase: "validating",
      leaseUntil: now() + LEASE,
      error: undefined,
    };
    await save(snapshot.rawOperation, checking);
    try {
      const result = await client.validate(key, snapshot.active.models);
      const ready =
        result.missing.length === 0 &&
        Boolean(
          operation.candidateExpiry &&
          Date.parse(operation.candidateExpiry) > now(),
        );
      await save(JSON.stringify(checking), {
        ...checking,
        phase: ready ? "ready" : "staged",
        leaseUntil: undefined,
        validatedAt: now(),
        modelCount: result.count,
        missingModels: result.missing,
        validatedModels: snapshot.active.models,
        error: result.missing.length
          ? "A configured model is absent from discovery. Verify its access before activation; models were not changed."
          : undefined,
      });
    } catch {
      await store.casOperation(JSON.stringify(checking), {
        ...checking,
        phase: "staged",
        leaseUntil: undefined,
        validatedAt: undefined,
        error:
          "Candidate validation failed. Check access or service availability; the active key was not changed.",
      });
    }
  }

  async function check(automatic = false) {
    let snapshot = await store.read();
    let operation = snapshot.operation;
    if (!operation) return;
    if (!automatic && operation.phase === "activated") {
      if (fingerprint(snapshot.active) !== operation.candidateFingerprint)
        throw new SoclaasError(
          "The active credential changed after activation. Review Settings.",
        );
      await options.changed();
      await save(snapshot.rawOperation, { ...operation, error: undefined });
      return;
    }
    if (["starting", "claiming", "cleaning"].includes(operation.phase)) {
      if ((operation.leaseUntil ?? 0) <= now())
        await uncertain(
          operation,
          "An interrupted request may have completed. Reconcile the named key in the portal before continuing.",
        );
      return;
    }
    if (operation.phase === "validating") {
      if ((operation.leaseUntil ?? 0) <= now())
        await save(snapshot.rawOperation, {
          ...operation,
          phase: "staged",
          leaseUntil: undefined,
          validatedAt: undefined,
          error: "Validation was interrupted. Check the candidate again.",
        });
      return;
    }
    if (operation.phase === "pending") {
      if ((operation.expiresAt ?? 0) <= now()) {
        await save(snapshot.rawOperation, {
          ...operation,
          phase: "expired",
          grant: undefined,
        });
        return;
      }
      if ((operation.nextPollAt ?? 0) > now()) return;
      // Decrypt before claiming; a broken encryption key cannot trigger a POST.
      const grant = JSON.parse(open(operation.grant!)) as { token: string };
      const claiming: Operation = {
        ...operation,
        phase: "claiming",
        leaseUntil: now() + LEASE,
      };
      if (!(await store.casOperation(snapshot.rawOperation, claiming))) return;
      try {
        const result = await client.claim(grant.token);
        if (result.status !== "claimed") {
          const interval =
            (operation.intervalMs ?? 5000) +
            (result.status === "slow-down" ? 5000 : 0);
          await save(JSON.stringify(claiming), {
            ...operation,
            phase: "pending",
            intervalMs: interval,
            nextPollAt: now() + interval,
          });
          return;
        }
        const candidateFingerprint = fingerprint({
          baseURL: API,
          key: result.key,
        });
        if (
          candidateFingerprint === operation.baseline ||
          candidateFingerprint === fingerprint(snapshot.active)
        )
          throw new SoclaasError(
            "The returned key matches an existing credential.",
          );
        await save(JSON.stringify(claiming), {
          ...operation,
          phase: "staged",
          grant: undefined,
          leaseUntil: undefined,
          candidate: options.seal(result.key),
          candidateFingerprint,
          lastFour: result.key.slice(-4),
          candidateExpiry: result.expiresAt,
          expirySource: result.expiresAt ? "provider" : undefined,
          keyId: result.keyId,
        });
      } catch {
        await uncertain(
          claiming,
          "The claim outcome is uncertain. Review the named key in the portal; the claim will not be replayed.",
        );
        return;
      }
      snapshot = await store.read();
      operation = snapshot.operation;
    }
    if (
      (operation?.phase === "staged" ||
        (!automatic && operation?.phase === "ready")) &&
      (!automatic || (!operation.error && !operation.validatedAt))
    )
      await validate(snapshot);
  }

  async function confirmExpiry(
    target: "active" | "candidate",
    value: string,
    keyId?: string,
  ) {
    const expiresAt = expiry(value);
    if (keyId && !/^\d{1,20}$/.test(keyId))
      throw new SoclaasError("Enter the key ID shown in the portal.");
    const snapshot = await store.read();
    requireConfigured(snapshot);
    if (target === "candidate") {
      const operation = snapshot.operation;
      if (
        !operation?.candidate ||
        !["staged", "ready"].includes(operation.phase)
      )
        throw new SoclaasError(
          "Wait for a staged candidate before confirming its expiry.",
        );
      if (Date.parse(expiresAt) <= now())
        throw new SoclaasError("The candidate expiry must be in the future.");
      await save(snapshot.rawOperation, {
        ...operation,
        candidateExpiry: expiresAt,
        expirySource: "owner-confirmed",
        keyId,
        phase:
          operation.validatedAt && !operation.missingModels?.length
            ? "ready"
            : "staged",
      });
    } else {
      const fp = fingerprint(snapshot.active);
      const prior =
        snapshot.metadata?.fingerprint === fp ? snapshot.metadata : null;
      const metadata: Metadata = {
        version: 1,
        fingerprint: fp,
        expiresAt,
        source: "owner-confirmed",
        keyId,
        previous: prior?.previous,
        notices: prior?.expiresAt === expiresAt ? prior.notices : [],
      };
      if (!(await store.casMetadata(snapshot.rawMetadata, metadata, fp)))
        failRace();
    }
  }

  async function activate(operationId: string) {
    const snapshot = await store.read();
    requireConfigured(snapshot);
    const operation = snapshot.operation;
    if (
      !operation ||
      operation.id !== operationId ||
      operation.phase !== "ready" ||
      !operation.candidate ||
      !operation.candidateExpiry ||
      Date.parse(operation.candidateExpiry) <= now()
    )
      throw new SoclaasError(
        "The candidate is not ready with a confirmed future expiry.",
      );
    if (operation.baseline !== fingerprint(snapshot.active)) failRace();
    const key = open(operation.candidate);
    const validation = await client.validate(key, snapshot.active.models);
    if (Date.parse(operation.candidateExpiry) <= now())
      throw new SoclaasError(
        "The candidate expired during validation. The active key was not changed.",
      );
    if (validation.missing.length)
      throw new SoclaasError(
        "A configured model is absent from discovery. Verify its access before activation.",
      );
    const currentMetadata =
      snapshot.metadata?.fingerprint === operation.baseline
        ? snapshot.metadata
        : null;
    const { previous: _previous, ...oldMetadata } = currentMetadata ?? {
      version: 1 as const,
      fingerprint: operation.baseline,
      notices: [],
    };
    void _previous;
    const metadata: Metadata = {
      version: 1,
      fingerprint: fingerprint({ key, baseURL: API }),
      expiresAt: operation.candidateExpiry,
      source: operation.expirySource,
      keyId: operation.keyId,
      notices: [],
      previous: options.seal(
        JSON.stringify({ key: snapshot.active.key, metadata: oldMetadata }),
      ),
    };
    const after: Operation = {
      ...operation,
      phase: "activated",
      candidate: undefined,
      grant: undefined,
      error: undefined,
      validatedAt: now(),
      validatedModels: snapshot.active.models,
    };
    if (
      !(await store.promote(
        snapshot.rawOperation!,
        after,
        operation.baseline,
        key,
        metadata,
      ))
    )
      failRace();
    try {
      await options.changed();
    } catch {
      await store.casOperation(JSON.stringify(after), {
        ...after,
        error:
          "The key was saved, but runtime verification is pending. Keep the previous provider key valid and check Settings again.",
      });
    }
  }

  async function rollback() {
    const snapshot = await store.read();
    requireConfigured(snapshot);
    const fp = fingerprint(snapshot.active);
    if (snapshot.operation && !completed.has(snapshot.operation.phase))
      throw new SoclaasError(
        "Finish or reconcile the pending replacement first.",
      );
    if (snapshot.metadata?.fingerprint !== fp || !snapshot.metadata.previous)
      throw new SoclaasError(
        "No matching encrypted rollback credential is available.",
      );
    const previous = JSON.parse(open(snapshot.metadata.previous)) as {
      key: string;
      metadata: Metadata;
    };
    if (
      typeof previous.key !== "string" ||
      previous.metadata.fingerprint !==
        fingerprint({ key: previous.key, baseURL: API })
    )
      throw new SoclaasError("The rollback record needs review.");
    const result = await client.validate(previous.key, snapshot.active.models);
    if (result.missing.length)
      throw new SoclaasError(
        "The previous key does not list every configured model.",
      );
    if (
      !(await store.restore(
        snapshot.rawMetadata!,
        fp,
        previous.key,
        { ...previous.metadata, previous: undefined },
        snapshot.active.models,
      ))
    )
      failRace();
    await options.changed();
  }

  async function cleanup(operationId: string) {
    const snapshot = await store.read();
    const operation = snapshot.operation;
    if (
      !operation ||
      operation.id !== operationId ||
      !operation.candidate ||
      !["staged", "ready"].includes(operation.phase)
    )
      throw new SoclaasError("Only a staged candidate can be cleaned up.");
    const key = open(operation.candidate);
    const fp = fingerprint({ key, baseURL: API });
    if (
      key === snapshot.active.key ||
      fp === operation.baseline ||
      fp === fingerprint(snapshot.active) ||
      fp !== operation.candidateFingerprint
    )
      throw new SoclaasError(
        "Cleanup refused: the candidate cannot be distinguished safely from an active or original key.",
      );
    const cleaning: Operation = {
      ...operation,
      phase: "cleaning",
      cleanupAttempted: true,
      leaseUntil: now() + LEASE,
    };
    await save(snapshot.rawOperation, cleaning);
    try {
      await client.revoke(key);
      if (!(await client.revoked(key)))
        throw new SoclaasError("Revocation was not confirmed.");
      await save(JSON.stringify(cleaning), {
        ...operation,
        phase: "discarded",
        candidate: undefined,
        grant: undefined,
        error: undefined,
      });
    } catch {
      await uncertain(
        cleaning,
        "Candidate cleanup is uncertain. Review only the named candidate in the portal; revocation will not be repeated automatically.",
      );
    }
  }

  async function resolve(operationId: string) {
    const snapshot = await store.read();
    const operation = snapshot.operation;
    if (
      !operation ||
      operation.id !== operationId ||
      !["uncertain", "expired"].includes(operation.phase)
    )
      throw new SoclaasError("There is no reviewable operation.");
    if (
      now() <
      (operation.expiresAt ?? operation.startedAt + 60 * 60_000) + 5000
    )
      throw new SoclaasError(
        "Wait for the recorded pairing deadline, or the one-hour review cooldown when its deadline is unknown, before clearing the guard.",
      );
    if (
      operation.candidate &&
      !(await client.revoked(open(operation.candidate)))
    )
      throw new SoclaasError(
        "The candidate is still valid. Revoke only that key in the portal before resolving this operation.",
      );
    await save(snapshot.rawOperation, {
      ...operation,
      phase: "discarded",
      candidate: undefined,
      grant: undefined,
      error: undefined,
    });
  }

  async function monitor(send: (text: string) => Promise<void>) {
    // A broken pairing operation must not silence an independent expiry alert.
    try {
      await check(true);
    } catch {
      /* Status still exposes the operation for review. */
    }
    const snapshot = await store.read();
    const fp = fingerprint(snapshot.active);
    const stored =
      snapshot.metadata?.fingerprint === fp ? snapshot.metadata : null;
    if (!configured(snapshot)) return;
    const metadata: Metadata = stored ?? {
      version: 1,
      fingerprint: fp,
      notices: [],
    };
    if (metadata.noticeLease && metadata.noticeLease.until > now()) return;
    const remaining = metadata.expiresAt
      ? Date.parse(metadata.expiresAt) - now()
      : Infinity;
    const milestone =
      remaining <= 0
        ? "expired"
        : remaining <= DAY
          ? "1 day"
          : remaining <= 3 * DAY
            ? "3 days"
            : remaining <= 7 * DAY
              ? "7 days"
              : null;
    const lease =
      milestone && !metadata.notices.includes(milestone)
        ? { id: id(), milestone, until: now() + LEASE }
        : undefined;
    const checked: Metadata = {
      ...metadata,
      lastCheckedAt: now(),
      noticeLease: lease,
    };
    if (!(await store.casMetadata(snapshot.rawMetadata, checked, fp)) || !lease)
      return;
    try {
      await send(
        `SoCLaaS key ${milestone === "expired" ? "has expired" : `expires within ${milestone}`} (${metadata.expiresAt}, UTC). Open NUSHelper Settings → Keys. Replacement and activation require your approval.`,
      );
      const latest = await store.read();
      if (
        latest.metadata?.fingerprint === fp &&
        latest.metadata.noticeLease?.id === lease.id
      )
        await store.casMetadata(
          latest.rawMetadata,
          {
            ...latest.metadata,
            notices: [...latest.metadata.notices, milestone!],
            noticeLease: undefined,
          },
          fp,
        );
    } catch {
      const latest = await store.read();
      if (latest.metadata?.noticeLease?.id === lease.id)
        await store.casMetadata(
          latest.rawMetadata,
          { ...latest.metadata, noticeLease: undefined },
          fp,
        );
      throw new SoclaasError("The expiry notification could not be confirmed.");
    }
  }

  return {
    status,
    start,
    check,
    confirmExpiry,
    activate,
    rollback,
    cleanup,
    resolve,
    monitor,
  };
}

export type ReplacementService = ReturnType<typeof createReplacement>;
