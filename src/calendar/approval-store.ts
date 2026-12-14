import { and, desc, eq, like, lt } from "drizzle-orm";
import { db } from "../db/client.js";
import { botSettings } from "../db/schema.js";
import { decryptSecret, encryptSecret } from "../settings/crypto.js";
import type { ApprovalRecord, ApprovalStore } from "./approvals.js";

// Short-lived internal records reuse the existing RLS-protected key/value
// table. They are excluded from settings loading and never become env vars.
// Entire payloads (arguments, Google request state and forms) are encrypted.
const PREFIX = "internal:google-approval:";

export function encryptedApprovalStore(botToken: () => string): ApprovalStore {
  const versions = new WeakMap<ApprovalRecord, string>();
  const key = (id: string) => `${PREFIX}${id}`;
  const read = (ciphertext: string, ownerId: string): ApprovalRecord | null => {
    const plaintext = decryptSecret(ciphertext, botToken());
    if (!plaintext) return null;
    try {
      const record = JSON.parse(plaintext) as ApprovalRecord;
      if (record.ownerId !== ownerId) return null;
      versions.set(record, ciphertext);
      return record;
    } catch {
      return null;
    }
  };
  return {
    async list(ownerId) {
      const rows = await db
        .select({ value: botSettings.value })
        .from(botSettings)
        .where(like(botSettings.key, `${PREFIX}%`))
        .orderBy(desc(botSettings.updatedAt))
        .limit(100);
      return rows.flatMap((row) => {
        const record = read(row.value, ownerId);
        return record ? [record] : [];
      });
    },
    async get(id, ownerId) {
      const [row] = await db
        .select({ value: botSettings.value })
        .from(botSettings)
        .where(eq(botSettings.key, key(id)))
        .limit(1);
      return row ? read(row.value, ownerId) : null;
    },
    async create(record) {
      // Retain recent uncertain outcomes for review; bounded storage without
      // a new migration or any credential in the settings audit trail.
      await db
        .delete(botSettings)
        .where(
          and(
            like(botSettings.key, `${PREFIX}%`),
            lt(botSettings.updatedAt, new Date(Date.now() - 7 * 86_400_000)),
          ),
        );
      const value = encryptSecret(JSON.stringify(record), botToken());
      await db.insert(botSettings).values({ key: key(record.id), value });
      versions.set(record, value);
    },
    async replace(before, after) {
      const expected = versions.get(before);
      if (
        !expected ||
        before.id !== after.id ||
        before.ownerId !== after.ownerId
      )
        return false;
      const value = encryptSecret(JSON.stringify(after), botToken());
      const rows = await db
        .update(botSettings)
        .set({ value, updatedAt: new Date() })
        .where(
          and(
            eq(botSettings.key, key(before.id)),
            eq(botSettings.value, expected),
          ),
        )
        .returning({ key: botSettings.key });
      if (rows.length !== 1) return false;
      versions.set(after, value);
      return true;
    },
  };
}
