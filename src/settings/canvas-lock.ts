import { sql } from "drizzle-orm";
import type { db } from "../db/client.js";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

// Transaction-scoped (safe with Supabase's transaction pooler), not a
// session lock. Manual settings writes and renewal promotion share it.
export async function canvasSettingsLock(tx: Transaction): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended('nushelper:canvas-settings', 0))`,
  );
}

export const isCanvasCredentialSetting = (key: string) =>
  ["CANVAS_API_TOKEN", "CANVAS_BASE_URL", "CANVAS_TOKEN_AUTO_RENEW"].includes(
    key,
  );
