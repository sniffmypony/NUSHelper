import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import { botSettings, botSecrets, settingsAudit } from "../db/schema.js";
import { decryptSecret, encryptSecret, lastFour } from "../settings/crypto.js";
import { canvasSettingsLock } from "../settings/canvas-lock.js";
import {
  CANVAS_PENDING_TOKEN,
  CANVAS_PREVIOUS_TOKEN,
  CANVAS_RENEWAL_ENABLED,
  CANVAS_RENEWAL_STATE,
  credentialFingerprint,
  parseRenewalState,
  type RenewalSnapshot,
  type RenewalState,
  type RenewalStore,
} from "./token-renewal.js";

type Reader = Pick<typeof db, "select">;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export function canvasRenewalStore(botToken: () => string): RenewalStore {
  async function credentials(reader: Reader) {
    const values = await reader
      .select()
      .from(botSettings)
      .where(
        inArray(botSettings.key, ["CANVAS_BASE_URL", CANVAS_RENEWAL_ENABLED]),
      );
    const [saved] = await reader
      .select()
      .from(botSecrets)
      .where(eq(botSecrets.key, "CANVAS_API_TOKEN"));
    const token =
      (saved ? decryptSecret(saved.ciphertext, botToken()) : null)?.trim() ||
      process.env.CANVAS_API_TOKEN?.trim() ||
      "";
    const base =
      values.find((v) => v.key === "CANVAS_BASE_URL")?.value.trim() ||
      process.env.CANVAS_BASE_URL?.trim() ||
      "";
    let origin = "";
    try {
      const url = new URL(base);
      if (url.protocol === "https:" && !url.username && !url.password)
        origin = url.origin;
    } catch {
      /* Not configured. */
    }
    const enabled =
      (values.find((v) => v.key === CANVAS_RENEWAL_ENABLED)?.value ??
        process.env[CANVAS_RENEWAL_ENABLED]) !== "false";
    return { token, origin, enabled };
  }
  async function saveSecret(tx: Tx, key: string, token: string) {
    const ciphertext = encryptSecret(token, botToken());
    const suffix = lastFour(token);
    await tx
      .insert(botSecrets)
      .values({ key, ciphertext, lastFour: suffix })
      .onConflictDoUpdate({
        target: botSecrets.key,
        set: { ciphertext, lastFour: suffix, updatedAt: new Date() },
      });
  }
  async function cas(tx: Tx, before: string | null, after: RenewalState) {
    const value = JSON.stringify(after);
    const rows =
      before === null
        ? await tx
            .insert(botSettings)
            .values({ key: CANVAS_RENEWAL_STATE, value })
            .onConflictDoNothing()
            .returning({ key: botSettings.key })
        : await tx
            .update(botSettings)
            .set({ value, updatedAt: new Date() })
            .where(
              and(
                eq(botSettings.key, CANVAS_RENEWAL_STATE),
                eq(botSettings.value, before),
              ),
            )
            .returning({ key: botSettings.key });
    return rows.length === 1;
  }
  return {
    async read(): Promise<RenewalSnapshot> {
      const credential = await credentials(db);
      const [state] = await db
        .select()
        .from(botSettings)
        .where(eq(botSettings.key, CANVAS_RENEWAL_STATE));
      const [pending] = await db
        .select()
        .from(botSecrets)
        .where(eq(botSecrets.key, CANVAS_PENDING_TOKEN));
      return {
        ...credential,
        rawState: state?.value ?? null,
        pendingToken: pending
          ? decryptSecret(pending.ciphertext, botToken())
          : null,
      };
    },
    async compareAndSet(before, after) {
      return db.transaction(async (tx) => {
        if (after.phase === "creating") {
          const current = await credentials(tx);
          if (
            !current.enabled ||
            credentialFingerprint(current.origin, current.token) !==
              after.fingerprint
          )
            return false;
        }
        return cas(tx, before, after);
      });
    },
    async savePending(before, after, token) {
      return db.transaction(async (tx) => {
        if (!(await cas(tx, before, after))) return false;
        await saveSecret(tx, CANVAS_PENDING_TOKEN, token);
        return true;
      });
    },
    async promote(before, after, token) {
      return db.transaction(async (tx) => {
        await canvasSettingsLock(tx);
        const [row] = await tx
          .select()
          .from(botSettings)
          .where(eq(botSettings.key, CANVAS_RENEWAL_STATE))
          .for("update");
        if (row?.value !== before) return false;
        const expected = parseRenewalState(before);
        const current = await credentials(tx);
        if (
          !expected ||
          expected.phase !== "pending" ||
          !current.enabled ||
          credentialFingerprint(current.origin, current.token) !==
            expected.fingerprint
        )
          return false;
        const [pending] = await tx
          .select()
          .from(botSecrets)
          .where(eq(botSecrets.key, CANVAS_PENDING_TOKEN));
        if (!pending || decryptSecret(pending.ciphertext, botToken()) !== token)
          return false;
        await saveSecret(tx, CANVAS_PREVIOUS_TOKEN, current.token);
        await saveSecret(tx, "CANVAS_API_TOKEN", token);
        await tx
          .delete(botSecrets)
          .where(eq(botSecrets.key, CANVAS_PENDING_TOKEN));
        if (!(await cas(tx, before, after)))
          throw new Error("Renewal state changed");
        await tx
          .insert(settingsAudit)
          .values({ key: "CANVAS_API_TOKEN", action: "automatically renewed" });
        return true;
      });
    },
  };
}
