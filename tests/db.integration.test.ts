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

  it("guards encrypted SoCLaaS staging, concurrent promotion, rollback and cleanup across instances", async () => {
    const { db, sql } = await connect();
    const { replacementStore } = await import("../src/soclaas/store.js");
    const { settingsStore: settings } =
      await import("../src/settings/store.js");
    const { encryptSecret, decryptSecret } =
      await import("../src/settings/crypto.js");
    const { API, OPERATION_KEY, METADATA_KEY, fingerprint } =
      await import("../src/soclaas/model.js");
    const token = "soclaas-fixture-encryption";
    const store = replacementStore(() => token);
    const other = replacementStore(() => token);
    const clean = async () => {
      await db.execute(
        sql`delete from bot_settings where key in (${OPERATION_KEY},${METADATA_KEY},'LLM_BASE_URL','SOCLAAS_BASE_URL','LLM_MODEL','SOCLAAS_MODEL','LLM_FALLBACK_MODEL','SOCLAAS_FALLBACK_MODEL')`,
      );
      await db.execute(
        sql`delete from bot_secrets where key in ('LLM_API_KEY','SOCLAAS_API_KEY')`,
      );
      await db.execute(
        sql`delete from settings_audit where key = 'LLM_API_KEY' and action like 'owner %SoCLaaS%'`,
      );
    };
    await clean();
    try {
      // Aliased website credentials take precedence over Vercel variables.
      await settings.setValue("LLM_BASE_URL", API);
      await settings.setValue("LLM_MODEL", "fixture-model");
      await settings.setSecret(
        "SOCLAAS_API_KEY",
        encryptSecret("fixture-original", token),
        "inal",
      );
      const initial = await store.read();
      expect(initial.active.key).toBe("fixture-original");
      const baseline = fingerprint(initial.active);
      const operation = {
        version: 1 as const,
        id: "fixture-soclaas-operation",
        phase: "starting" as const,
        baseline,
        name: "Fixture only",
        startedAt: Date.now(),
      };
      // Independent requests race; queries within each transaction are sequential.
      const starts = await Promise.all([
        store.casOperation(null, operation),
        other.casOperation(null, operation),
      ]);
      expect(starts.filter(Boolean)).toHaveLength(1);
      const candidate = "fixture-candidate";
      const ready = {
        ...operation,
        phase: "ready" as const,
        candidate: encryptSecret(candidate, token),
        candidateFingerprint: fingerprint({ key: candidate, baseURL: API }),
        lastFour: "date",
        candidateExpiry: "2099-01-01T00:00:00.000Z",
        validatedModels: ["fixture-model"],
      };
      expect(await store.casOperation(JSON.stringify(operation), ready)).toBe(
        true,
      );
      expect((await settings.values()).has(OPERATION_KEY)).toBe(false);
      expect((await settings.secrets()).has("LLM_API_KEY")).toBe(false);
      expect((await store.read()).rawOperation).not.toContain(candidate);
      const activeMetadata = {
        version: 1 as const,
        fingerprint: baseline,
        notices: [],
      };
      const metadata = {
        version: 1 as const,
        fingerprint: ready.candidateFingerprint,
        expiresAt: ready.candidateExpiry,
        previous: encryptSecret(
          JSON.stringify({ key: initial.active.key, metadata: activeMetadata }),
          token,
        ),
        notices: [],
      };
      const promoted = {
        ...ready,
        phase: "activated" as const,
        candidate: undefined,
      };
      const promotions = await Promise.all([
        store.promote(
          JSON.stringify(ready),
          promoted,
          baseline,
          candidate,
          metadata,
        ),
        other.promote(
          JSON.stringify(ready),
          promoted,
          baseline,
          candidate,
          metadata,
        ),
      ]);
      expect(promotions.filter(Boolean)).toHaveLength(1);
      expect(
        decryptSecret(
          (await settings.secrets()).get("LLM_API_KEY")!.ciphertext,
          token,
        ),
      ).toBe(candidate);
      expect((await store.read()).rawMetadata).not.toContain(
        "fixture-original",
      );
      expect((await settings.audit(1))[0].action).toBe(
        "owner activated validated SoCLaaS candidate",
      );
      expect(
        await store.casOperation(JSON.stringify(promoted), {
          ...ready,
          phase: "cleaning" as const,
          cleanupAttempted: true,
        }),
      ).toBe(false);
      // Restoration compares both the active key and the metadata revision.
      expect(
        await store.restore(
          JSON.stringify(metadata),
          metadata.fingerprint,
          "fixture-original",
          activeMetadata,
          ["fixture-model"],
        ),
      ).toBe(true);
      expect((await store.read()).active.key).toBe("fixture-original");
      const restored = await store.read();
      expect(await store.casOperation(restored.rawOperation, ready)).toBe(true);
      await settings.setSecret(
        "LLM_API_KEY",
        encryptSecret("fixture-manual", token),
        "nual",
      );
      expect(
        await store.promote(
          JSON.stringify(ready),
          promoted,
          baseline,
          candidate,
          metadata,
        ),
      ).toBe(false);
      expect((await store.read()).active.key).toBe("fixture-manual");
      // Lock manual writes while a revocation may still be in flight.
      const cleaning = {
        ...ready,
        phase: "cleaning" as const,
        cleanupAttempted: true,
      };
      expect(await store.casOperation(JSON.stringify(ready), cleaning)).toBe(
        true,
      );
      await expect(
        settings.setSecret(
          "LLM_API_KEY",
          encryptSecret(candidate, token),
          "date",
        ),
      ).rejects.toThrow("cleanup");
      await expect(settings.clearValue("LLM_BASE_URL")).rejects.toThrow(
        "cleanup",
      );
      await expect(settings.clearSecret("SOCLAAS_API_KEY")).rejects.toThrow(
        "cleanup",
      );
      const uncertain = { ...cleaning, phase: "uncertain" as const };
      expect(
        await store.casOperation(JSON.stringify(cleaning), uncertain),
      ).toBe(true);
      await expect(
        settings.setValue("LLM_MODEL", "other-model"),
      ).rejects.toThrow("cleanup");
      expect((await store.read()).active.key).toBe("fixture-manual");
    } finally {
      await clean();
    }
  });

  it("encrypts website Google approvals, excludes them from settings, and claims them once", async () => {
    const { db, sql } = await connect();
    const { randomUUID } = await import("node:crypto");
    const { encryptedApprovalStore } =
      await import("../src/calendar/approval-store.js");
    const { settingsStore } = await import("../src/settings/store.js");
    const store = encryptedApprovalStore(() => "fixture-encryption-key");
    const otherInstance = encryptedApprovalStore(
      () => "fixture-encryption-key",
    );
    const record = {
      id: randomUUID(),
      revision: randomUUID(),
      ownerId: "approval-fixture-owner",
      binding: "fixture-binding",
      name: "create_event",
      args: { summary: "Private fixture event" },
      challenge: { requestState: "private-opaque-request-state", forms: [] },
      status: "pending" as const,
      expiresAt: Date.now() + 15 * 60_000,
    };
    const key = `internal:google-approval:${record.id}`;
    try {
      await store.create(record);
      const [stored] = await db.execute(
        sql`select value from bot_settings where key = ${key}`,
      );
      expect(String(stored.value)).not.toContain("Private fixture");
      expect(String(stored.value)).not.toContain("private-opaque");
      expect((await settingsStore.values()).has(key)).toBe(false);
      expect(await store.get(record.id, "other-owner")).toBeNull();
      expect(
        await encryptedApprovalStore(() => "wrong-key").get(
          record.id,
          record.ownerId,
        ),
      ).toBeNull();
      const first = await store.get(record.id, record.ownerId);
      const second = await otherInstance.get(record.id, record.ownerId);
      expect(first?.challenge.requestState).toBe(
        "private-opaque-request-state",
      );
      // Separate instances race, as independent website requests do.
      const claims = await Promise.all([
        store.replace(first!, { ...first!, status: "processing" }),
        otherInstance.replace(second!, { ...second!, status: "processing" }),
      ]);
      expect(claims.filter(Boolean)).toHaveLength(1);
    } finally {
      await db.execute(sql`delete from bot_settings where key = ${key}`);
    }
  });

  it("durably guards server-assigned calendar creation against concurrent and stale retries", async () => {
    const { db, sql } = await connect();
    const { randomUUID } = await import("node:crypto");
    const { DrizzleCalendarStore } = await import("../src/calendar/store.js");
    const store = new DrizzleCalendarStore();
    const operationId = randomUUID();
    const owner = "calendar-create-guard-fixture";
    const now = new Date();
    try {
      await store.createPending({
        operationId,
        ownerId: owner,
        chatId: "fixture-chat",
        messageId: 1,
        sourceLine: 0,
        kind: "create",
        title: "Fixture only",
        startDateTime: "2026-12-21T14:00:00+08:00",
        endDateTime: "2026-12-21T17:00:00+08:00",
        repeat: null,
        googleEventId: null,
        targetMappingId: null,
        expiresAt: new Date(now.getTime() + 15 * 60_000),
      });
      expect(
        await store.guardServerAssignedCreate(operationId, owner, now),
      ).toBe(false);
      expect(await store.claimPending(operationId, owner, now)).not.toBeNull();
      expect(
        await store.guardServerAssignedCreate(operationId, "other-owner", now),
      ).toBe(false);
      expect(
        await store.guardServerAssignedCreate(
          operationId,
          owner,
          new Date(now.getTime() + 16 * 60_000),
        ),
      ).toBe(false);
      // Independent requests must race on the database's atomic transition.
      const claims = await Promise.all([
        store.guardServerAssignedCreate(operationId, owner, now),
        store.guardServerAssignedCreate(operationId, owner, now),
      ]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      expect((await store.getPending(operationId, owner))?.status).toBe(
        "failed",
      );
      await store.releasePending(operationId, owner, now);
      expect((await store.getPending(operationId, owner))?.status).toBe(
        "failed",
      );
      expect(
        await store.claimPending(
          operationId,
          owner,
          new Date(now.getTime() + 3 * 60_000),
        ),
      ).toBeNull();
      await store.releasePending(operationId, "other-owner", now, true);
      expect((await store.getPending(operationId, owner))?.status).toBe(
        "failed",
      );
      await store.releasePending(operationId, owner, now, true);
      expect((await store.getPending(operationId, owner))?.status).toBe(
        "pending",
      );
      expect(await store.claimPending(operationId, owner, now)).not.toBeNull();
      expect(
        await store.guardServerAssignedCreate(operationId, owner, now),
      ).toBe(true);
      await store.completePending(operationId, owner);
      expect((await store.getPending(operationId, owner))?.status).toBe(
        "completed",
      );
    } finally {
      await db.execute(
        sql`delete from calendar_pending_events where operation_id = ${operationId}`,
      );
    }
  });

  async function renewalFixture(
    run: (
      fixture: Awaited<ReturnType<typeof renewalConnection>>,
    ) => Promise<void>,
  ) {
    const fixture = await renewalConnection();
    const clean = async () => {
      await fixture.db.execute(
        fixture.sql`delete from bot_settings where key in ('CANVAS_BASE_URL','CANVAS_TOKEN_AUTO_RENEW','CANVAS_TOKEN_RENEWAL_STATE')`,
      );
      await fixture.db.execute(
        fixture.sql`delete from bot_secrets where key in ('CANVAS_API_TOKEN','CANVAS_API_TOKEN_PENDING','CANVAS_API_TOKEN_PREVIOUS')`,
      );
      await fixture.db.execute(
        fixture.sql`delete from settings_audit where key = 'CANVAS_API_TOKEN' and action = 'automatically renewed'`,
      );
    };
    await clean();
    try {
      await fixture.settings.setValue(
        "CANVAS_BASE_URL",
        "https://canvas.nus.edu.sg",
      );
      await fixture.settings.setValue("CANVAS_TOKEN_AUTO_RENEW", "true");
      await fixture.settings.setSecret(
        "CANVAS_API_TOKEN",
        fixture.encrypt("old-fixture", fixture.key),
        "ture",
      );
      await run(fixture);
    } finally {
      await clean();
    }
  }

  async function renewalConnection() {
    const connection = await connect();
    const { canvasRenewalStore } =
      await import("../src/canvas/renewal-store.js");
    const { settingsStore: settings } =
      await import("../src/settings/store.js");
    const { encryptSecret: encrypt, decryptSecret: decrypt } =
      await import("../src/settings/crypto.js");
    const { credentialFingerprint } =
      await import("../src/canvas/token-renewal.js");
    const key = "renewal-fixture-bot-key";
    const store = canvasRenewalStore(() => key);
    const state = {
      phase: "creating" as const,
      operation: "fixture-op",
      fingerprint: credentialFingerprint(
        "https://canvas.nus.edu.sg",
        "old-fixture",
      ),
      origin: "https://canvas.nus.edu.sg",
      startedAt: "2026-12-09T00:00:00Z",
      purpose: "fixture-purpose",
      userId: "42",
    };
    return {
      ...connection,
      store,
      settings,
      encrypt,
      decrypt,
      key,
      state,
      credentialFingerprint,
    };
  }

  it("persists pending tokens encrypted and atomically activates only the validated replacement", async () =>
    renewalFixture(
      async ({
        store,
        settings,
        key,
        decrypt,
        state,
        credentialFingerprint,
      }) => {
        expect(await store.compareAndSet(null, state)).toBe(true);
        const pending = {
          ...state,
          phase: "pending" as const,
          tokenId: "123",
          expiresAt: "2027-01-08T00:00:00Z",
        };
        expect(
          await store.savePending(
            JSON.stringify(state),
            pending,
            "new-fixture",
          ),
        ).toBe(true);
        let secrets = await settings.secrets();
        expect(
          secrets.get("CANVAS_API_TOKEN_PENDING")?.ciphertext,
        ).not.toContain("new-fixture");
        expect(decrypt(secrets.get("CANVAS_API_TOKEN")!.ciphertext, key)).toBe(
          "old-fixture",
        );
        const ready = {
          ...pending,
          phase: "ready" as const,
          fingerprint: credentialFingerprint(state.origin, "new-fixture"),
        };
        expect(
          await store.promote(JSON.stringify(pending), ready, "new-fixture"),
        ).toBe(true);
        secrets = await settings.secrets();
        expect(decrypt(secrets.get("CANVAS_API_TOKEN")!.ciphertext, key)).toBe(
          "new-fixture",
        );
        expect(
          decrypt(secrets.get("CANVAS_API_TOKEN_PREVIOUS")!.ciphertext, key),
        ).toBe("old-fixture");
        expect(secrets.has("CANVAS_API_TOKEN_PENDING")).toBe(false);
        expect((await settings.audit(1))[0]).toMatchObject({
          key: "CANVAS_API_TOKEN",
          action: "automatically renewed",
        });
        expect(
          await store.promote(JSON.stringify(pending), ready, "new-fixture"),
        ).toBe(false);
      },
    ));

  it("does not overwrite a manually changed Canvas key or activate after renewal is disabled", async () =>
    renewalFixture(
      async ({
        store,
        settings,
        key,
        encrypt,
        decrypt,
        state,
        credentialFingerprint,
      }) => {
        expect(await store.compareAndSet(null, state)).toBe(true);
        const pending = {
          ...state,
          phase: "pending" as const,
          tokenId: "123",
          expiresAt: "2027-01-08T00:00:00Z",
        };
        await store.savePending(JSON.stringify(state), pending, "new-fixture");
        await settings.setSecret(
          "CANVAS_API_TOKEN",
          encrypt("manual-fixture", key),
          "ture",
        );
        const ready = {
          ...pending,
          phase: "ready" as const,
          fingerprint: credentialFingerprint(state.origin, "new-fixture"),
        };
        expect(
          await store.promote(JSON.stringify(pending), ready, "new-fixture"),
        ).toBe(false);
        expect(
          decrypt(
            (await settings.secrets()).get("CANVAS_API_TOKEN")!.ciphertext,
            key,
          ),
        ).toBe("manual-fixture");
        await settings.setSecret(
          "CANVAS_API_TOKEN",
          encrypt("old-fixture", key),
          "ture",
        );
        await settings.setValue("CANVAS_TOKEN_AUTO_RENEW", "false");
        expect(
          await store.promote(JSON.stringify(pending), ready, "new-fixture"),
        ).toBe(false);
        expect(await store.compareAndSet(JSON.stringify(pending), state)).toBe(
          false,
        );
      },
    ));

  it("claims one durable renewal operation across independent concurrent requests", async () =>
    renewalFixture(async ({ store, state }) => {
      const claims = await Promise.all([
        store.compareAndSet(null, state),
        store.compareAndSet(null, { ...state, operation: "other" }),
      ]);
      expect(claims.filter(Boolean)).toHaveLength(1);
    }));

  it("a concurrent manual Canvas key update wins over renewal promotion", async () =>
    renewalFixture(
      async ({
        store,
        settings,
        key,
        encrypt,
        decrypt,
        state,
        credentialFingerprint,
      }) => {
        await store.compareAndSet(null, state);
        const pending = {
          ...state,
          phase: "pending" as const,
          tokenId: "123",
          expiresAt: "2027-01-08T00:00:00Z",
        };
        await store.savePending(JSON.stringify(state), pending, "new-fixture");
        const ready = {
          ...pending,
          phase: "ready" as const,
          fingerprint: credentialFingerprint(state.origin, "new-fixture"),
        };
        // Separate requests race for the transaction-scoped settings lock.
        await Promise.all([
          store.promote(JSON.stringify(pending), ready, "new-fixture"),
          settings.setSecret(
            "CANVAS_API_TOKEN",
            encrypt("manual-fixture", key),
            "ture",
          ),
        ]);
        expect(
          decrypt(
            (await settings.secrets()).get("CANVAS_API_TOKEN")!.ciphertext,
            key,
          ),
        ).toBe("manual-fixture");
      },
    ));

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

  it("settles queries and transactions when concurrency exceeds the pool size", async () => {
    const { db, sql } = await connect();
    const work = Array.from({ length: 24 }, (_, i) =>
      i % 3 === 0
        ? db.transaction(async (tx) => {
            const rows = Array.from(
              await tx.execute(sql`select ${i}::int as n, pg_sleep(0.03)`),
            ) as Array<{ n: number }>;
            return rows[0].n;
          })
        : db.execute(sql`select ${i}::int as n, pg_sleep(0.03)`).then(
            (rows) => (Array.from(rows) as Array<{ n: number }>)[0].n,
          ),
    );
    const results = await Promise.all(work);
    expect(results).toEqual(Array.from({ length: 24 }, (_, i) => i));
  }, 15000);

  it("serializes concurrent transactional updates without losing writes", async () => {
    const { db, sql } = await connect();
    await db.execute(sql`create table if not exists client_upgrade_counter (id int primary key, n int not null)`);
    try {
      await db.execute(sql`insert into client_upgrade_counter (id, n) values (1, 0)
        on conflict (id) do update set n = 0`);
      await Promise.all(
        Array.from({ length: 16 }, () =>
          db.transaction(async (tx) => {
            await tx.execute(sql`update client_upgrade_counter set n = n + 1 where id = 1`);
          }),
        ),
      );
      const rows = Array.from(
        await db.execute(sql`select n from client_upgrade_counter where id = 1`),
      ) as Array<{ n: number }>;
      expect(rows[0].n).toBe(16);
    } finally {
      await db.execute(sql`drop table if exists client_upgrade_counter`);
    }
  }, 15000);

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
