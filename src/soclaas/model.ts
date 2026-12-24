import { createHash } from "node:crypto";

export const PORTAL = "https://soclaas-portal.comp.nus.edu.sg";
export const API = "https://soclaas-api.comp.nus.edu.sg/v1";
export const OPERATION_KEY = "internal:soclaas:replacement";
export const METADATA_KEY = "internal:soclaas:metadata";
export const DAY = 86_400_000;

export interface Credential {
  key: string;
  baseURL: string;
  models: string[];
}

export function isSoclaas(base: string): boolean {
  return base.replace(/\/+$/, "") === API;
}

export function fingerprint(
  credential: Pick<Credential, "key" | "baseURL">,
): string {
  return createHash("sha256")
    .update(`${credential.baseURL.replace(/\/+$/, "")}\n${credential.key}`)
    .digest("hex");
}

export class SoclaasError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SoclaasError";
  }
}

export type Phase =
  | "starting"
  | "pending"
  | "claiming"
  | "staged"
  | "validating"
  | "ready"
  | "activated"
  | "rolled-back"
  | "cleaning"
  | "discarded"
  | "expired"
  | "uncertain";

export interface Operation {
  version: 1;
  id: string;
  phase: Phase;
  baseline: string;
  name: string;
  startedAt: number;
  leaseUntil?: number;
  expiresAt?: number;
  nextPollAt?: number;
  intervalMs?: number;
  grant?: string; // encrypted { token, code, url }
  candidate?: string; // encrypted API key; never a runtime override
  candidateFingerprint?: string;
  lastFour?: string;
  keyId?: string;
  candidateExpiry?: string;
  expirySource?: "provider" | "owner-confirmed";
  validatedAt?: number;
  modelCount?: number;
  missingModels?: string[];
  validatedModels?: string[];
  cleanupAttempted?: boolean;
  error?: string; // fixed application messages only
}

export interface Metadata {
  version: 1;
  fingerprint: string;
  expiresAt?: string;
  keyId?: string;
  source?: "provider" | "owner-confirmed";
  previous?: string; // encrypted rollback snapshot, one generation only
  notices: string[];
  lastCheckedAt?: number;
  noticeLease?: { id: string; milestone: string; until: number };
}

export interface Snapshot {
  active: Credential;
  operation: Operation | null;
  rawOperation: string | null;
  metadata: Metadata | null;
  rawMetadata: string | null;
}

export interface ReplacementStore {
  read(): Promise<Snapshot>;
  casOperation(before: string | null, after: Operation): Promise<boolean>;
  casMetadata(
    before: string | null,
    after: Metadata,
    expected: string,
  ): Promise<boolean>;
  promote(
    before: string,
    after: Operation,
    expected: string,
    key: string,
    metadata: Metadata,
  ): Promise<boolean>;
  restore(
    before: string,
    expected: string,
    key: string,
    metadata: Metadata,
    models: string[],
  ): Promise<boolean>;
}

export interface SetupGrant {
  token: string;
  code: string;
  url: string;
  expiresIn: number;
  intervalMs: number;
}

export type Claim =
  | { status: "pending" | "slow-down" }
  | { status: "claimed"; key: string; expiresAt?: string; keyId?: string };

export interface PortalClient {
  start(): Promise<SetupGrant>;
  claim(token: string): Promise<Claim>;
  validate(
    key: string,
    models: string[],
  ): Promise<{ count: number; missing: string[] }>;
  revoke(key: string): Promise<void>;
  revoked(key: string): Promise<boolean>;
}

export function expiry(value: string): string {
  if (
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{3})?)?Z$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw new SoclaasError(
      "Enter the actual portal expiry as a UTC date and time.",
    );
  }
  const normalized = new Date(value).toISOString();
  if (normalized.slice(0, 16) !== value.slice(0, 16)) {
    throw new SoclaasError(
      "Enter the actual portal expiry as a UTC date and time.",
    );
  }
  return normalized;
}

export function parseOperation(raw: string | null): Operation | null {
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as Operation;
    if (
      value.version !== 1 ||
      !value.id ||
      !value.baseline ||
      !value.name ||
      !Number.isFinite(value.startedAt) ||
      ![
        "starting",
        "pending",
        "claiming",
        "staged",
        "validating",
        "ready",
        "activated",
        "rolled-back",
        "cleaning",
        "discarded",
        "expired",
        "uncertain",
      ].includes(value.phase)
    )
      throw new Error();
    if (value.candidateExpiry) expiry(value.candidateExpiry);
    return value;
  } catch {
    throw new SoclaasError(
      "The replacement record needs review. No new request was started.",
    );
  }
}

export function parseMetadata(raw: string | null): Metadata | null {
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as Metadata;
    if (
      value.version !== 1 ||
      !value.fingerprint ||
      !Array.isArray(value.notices) ||
      value.notices.some((n) => typeof n !== "string")
    )
      throw new Error();
    if (value.expiresAt) expiry(value.expiresAt);
    return value;
  } catch {
    throw new SoclaasError("The AI expiry record needs review.");
  }
}
