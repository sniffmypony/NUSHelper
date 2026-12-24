import { eq, sql } from "drizzle-orm";
import type { db } from "../db/client.js";
import { botSettings } from "../db/schema.js";
import {
  OPERATION_KEY,
  parseOperation,
  SoclaasError,
} from "../soclaas/model.js";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function aiSettingsLock(tx: Transaction): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended('nushelper:ai-settings', 0))`,
  );
}

// Keep an in-flight or uncertain revocation target from becoming the active
// credential through a concurrent manual write or rollback.
export async function assertAiWriteAllowed(tx: Transaction): Promise<void> {
  const [row] = await tx
    .select()
    .from(botSettings)
    .where(eq(botSettings.key, OPERATION_KEY));
  const operation = parseOperation(row?.value ?? null);
  if (
    operation?.phase === "cleaning" ||
    (operation?.phase === "uncertain" && operation.cleanupAttempted)
  ) {
    throw new SoclaasError(
      "Finish or reconcile candidate cleanup before changing AI credentials.",
    );
  }
}

export const isAiCredentialSetting = (key: string) =>
  [
    "LLM_API_KEY",
    "SOCLAAS_API_KEY",
    "LLM_BASE_URL",
    "SOCLAAS_BASE_URL",
    "LLM_MODEL",
    "SOCLAAS_MODEL",
    "LLM_FALLBACK_MODEL",
    "SOCLAAS_FALLBACK_MODEL",
  ].includes(key);
