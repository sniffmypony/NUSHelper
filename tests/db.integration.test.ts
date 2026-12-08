import { describe, expect, it } from "vitest";

// Against a real Postgres (CI's migrations job sets TEST_DATABASE_URL; it
// is skipped elsewhere). Guards the database client's settings: #57 broke
// every transaction while all the unit tests passed.
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("the database client against Postgres", () => {
  async function connect() {
    process.env.DATABASE_URL = url;
    const { db } = await import("../src/db/client.js");
    const { sql } = await import("drizzle-orm");
    return { db, sql };
  }

  it("commits and rolls back transactions", async () => {
    const { db, sql } = await connect();
    await db.execute(sql`create table if not exists client_check (n int)`);
    await db.transaction(async (tx) => {
      await tx.execute(sql`insert into client_check values (1)`);
    });
    await expect(
      db.transaction(async (tx) => {
        await tx.execute(sql`insert into client_check values (2)`);
        throw new Error("roll back");
      }),
    ).rejects.toThrow("roll back");
    const rows = Array.from(
      await db.execute(sql`select n from client_check order by n`),
    ) as Array<{ n: number }>;
    expect(rows.map((row) => row.n)).toEqual([1]);
    await db.execute(sql`drop table client_check`);
  });

  it("runs a transaction while another query is still running", async () => {
    const { db, sql } = await connect();
    const slow = db.execute(sql`select pg_sleep(0.3)`);
    const result = await db.transaction(async (tx) =>
      Array.from(await tx.execute(sql`select 7 as n`)),
    );
    await slow;
    expect(result).toEqual([{ n: 7 }]);
  });

  it("runs concurrent queries on separate connections, not one after another", async () => {
    const { db, sql } = await connect();
    const started = Date.now();
    await Promise.all(
      Array.from({ length: 6 }, () => db.execute(sql`select pg_sleep(0.4)`)),
    );
    // Six 0.4 s queries on one connection would take 2.4 s.
    expect(Date.now() - started).toBeLessThan(1500);
  });

  // "That's all" on the 11:30pm expenditure message (#43 sent a raw Date in
  // sql``, which Postgres refused, so the button always failed).
  it("finishes a day with That's all", async () => {
    const { db, sql } = await connect();
    const { expenditureStore } = await import("../src/expenditure-store.js");
    const date = "2001-01-02";
    await db.execute(
      sql`delete from expenditure_days where spend_date = ${date}`,
    );
    const first = new Date("2001-01-02T15:30:00Z");
    expect(await expenditureStore.finishDay(date, "1", first)).toEqual({
      totalCents: 0,
    });
    // Again later: still logged, and the first time is kept.
    await expenditureStore.finishDay(
      date,
      "1",
      new Date("2001-01-02T16:00:00Z"),
    );
    const [row] = Array.from(
      await db.execute(
        sql`select status, logged_at from expenditure_days where spend_date = ${date}`,
      ),
    ) as Array<{ status: string; logged_at: string | Date }>;
    expect(row.status).toBe("logged");
    expect(new Date(row.logged_at).toISOString()).toBe(first.toISOString());
    await db.execute(
      sql`delete from expenditure_days where spend_date = ${date}`,
    );
  });

  // These dates belong only to this isolated test database.
  async function spendingFixture(
    run: (
      fixture: Awaited<ReturnType<typeof spendingConnection>>,
    ) => Promise<void>,
  ) {
    const fixture = await spendingConnection();
    const clean = () =>
      fixture.db.execute(
        fixture.sql`delete from expenditure_days where spend_date between '2001-02-01' and '2001-02-07'`,
      );
    await clean();
    try {
      await run(fixture);
    } finally {
      await clean();
    }
  }

  async function spendingConnection() {
    const connection = await connect();
    const { expenditureStore: store } =
      await import("../src/expenditure-store.js");
    return {
      ...connection,
      store,
      now: new Date("2001-02-08T12:00:00Z"),
      owner: "batch-integration-owner",
      chat: "batch-integration-chat",
    };
  }

  const batch = [1, 2, 3, 4, 5].map((day) => ({
    date: `2001-02-0${day}`,
    amountCents: 5860,
    mode: "add" as const,
  }));

  it("adds the same amount to five dates and deduplicates a replay per date", async () =>
    spendingFixture(async ({ store, db, sql, now, owner, chat }) => {
      await db.execute(
        sql`insert into expenditure_days(spend_date,total_cents,status) values('2001-02-01',11915,'logged')`,
      );
      const applied = await store.applyDatedInputs(
        owner,
        chat,
        100,
        batch,
        now,
      );
      expect(applied.map((r) => r.kind)).toEqual(Array(5).fill("applied"));
      expect(applied.map((r) => r.totalCents)).toEqual([
        17775, 5860, 5860, 5860, 5860,
      ]);
      expect(
        (await store.applyDatedInputs(owner, chat, 100, batch, now)).map(
          (r) => r.kind,
        ),
      ).toEqual(Array(5).fill("duplicate"));
      const later = await store.applyDatedInputs(
        owner,
        chat,
        101,
        [batch[0]],
        now,
      );
      expect(later[0].totalCents).toBe(23635);
      expect(
        (await store.entriesForDate(owner, batch[0].date)).map(
          (e) => e.amountCents,
        ),
      ).toEqual([5860, 5860]);
    }));

  it("rolls back the entire batch if one removal would make a total negative", async () =>
    spendingFixture(async ({ store, now, owner, chat }) => {
      await expect(
        store.applyDatedInputs(
          owner,
          chat,
          100,
          [batch[0], { ...batch[1], mode: "remove" }],
          now,
        ),
      ).rejects.toThrow("Cannot remove");
      expect(await store.daysInRange(batch[0].date, batch[1].date)).toEqual([]);
    }));

  it("rejects changed arguments for an already saved date without partially writing earlier dates", async () =>
    spendingFixture(async ({ store, now, owner, chat }) => {
      await store.applyDatedInputs(owner, chat, 100, [batch[1]], now);
      await expect(
        store.applyDatedInputs(
          owner,
          chat,
          100,
          [batch[0], { ...batch[1], amountCents: 100 }],
          now,
        ),
      ).rejects.toThrow("already recorded a different adjustment");
      expect(await store.daysInRange(batch[0].date, batch[1].date)).toEqual([
        { spendDate: batch[1].date, totalCents: 5860, status: "logged" },
      ]);
    }));

  it("leaves the existing numeric-reply session intact and recognises legacy message writes", async () =>
    spendingFixture(async ({ store, now, owner, chat }) => {
      await store.openEditSession(owner, chat, batch[0].date, "add", now);
      await store.applyInput(owner, chat, 100, 5860, now);
      await store.openEditSession(owner, chat, "2001-02-07", "remove", now);
      const result = await store.applyDatedInputs(
        owner,
        chat,
        100,
        [batch[0], batch[1]],
        now,
      );
      expect(result.map((r) => r.kind)).toEqual(["duplicate", "applied"]);
      expect(await store.getActiveSession(owner, chat, now)).toMatchObject({
        spendDate: "2001-02-07",
        mode: "remove",
      });
    }));

  it("deduplicates concurrent retries and preserves independent concurrent additions", async () =>
    spendingFixture(async ({ store, now, owner, chat }) => {
      // These are separate requests/transactions, not pipelined queries in one request.
      const results = await Promise.all([
        store.applyDatedInputs(owner, chat, 100, batch, now),
        store.applyDatedInputs(owner, chat, 100, batch, now),
      ]);
      expect(results.flat().filter((r) => r.kind === "applied")).toHaveLength(
        5,
      );
      await Promise.all([
        store.applyDatedInputs(owner, chat, 101, batch, now),
        store.applyDatedInputs(owner, chat, 102, [...batch].reverse(), now),
      ]);
      expect(
        (await store.daysInRange(batch[0].date, batch[4].date)).map(
          (r) => r.totalCents,
        ),
      ).toEqual(Array(5).fill(17580));
    }));

  it("validates every date before writing any entries", async () =>
    spendingFixture(async ({ store, now, owner, chat }) => {
      for (const date of ["2001-02-30", "2001-02-09", "1999-01-01"])
        await expect(
          store.applyDatedInputs(
            owner,
            chat,
            100,
            [batch[0], { ...batch[1], date }],
            now,
          ),
        ).rejects.toThrow("Every date");
      await expect(
        store.applyDatedInputs(owner, chat, 100, [batch[0], batch[0]], now),
      ).rejects.toThrow("Combine amounts");
      expect(await store.daysInRange(batch[0].date, batch[4].date)).toEqual([]);
    }));
});
