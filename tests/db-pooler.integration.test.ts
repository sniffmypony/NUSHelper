import { describe, expect, it } from "vitest";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { sql } from "drizzle-orm";

// Run only against an isolated staging Supabase transaction-pooler endpoint.
// Do not point TEST_POOLER_DATABASE_URL at production.
const poolerUrl = process.env.TEST_POOLER_DATABASE_URL;

describe.skipIf(!poolerUrl)("Supabase transaction pooler smoke test", () => {
  it("supports concurrent Drizzle reads and transactional rollback", async () => {
    const client = postgres(poolerUrl!, {
      prepare: false,
      max: 10,
      idle_timeout: 20,
    });
    const db = drizzle(client);
    try {
      const results = await Promise.all(
        Array.from({ length: 16 }, (_, n) =>
          db.execute(sql`select ${n}::int as n`).then(
            (rows) => (Array.from(rows) as Array<{ n: number }>)[0].n,
          ),
        ),
      );
      expect(results).toEqual(Array.from({ length: 16 }, (_, i) => i));
      await expect(
        db.transaction(async (tx) => {
          await tx.execute(sql`select 1`);
          throw new Error("expected rollback");
        }),
      ).rejects.toThrow("expected rollback");
      expect(Array.from(await db.execute(sql`select 42::int as n`))).toEqual([
        { n: 42 },
      ]);
    } finally {
      await client.end({ timeout: 5 });
    }
  }, 20000);
});
