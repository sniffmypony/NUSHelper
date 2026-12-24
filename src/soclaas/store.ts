import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import { botSecrets, botSettings, settingsAudit } from "../db/schema.js";
import { decryptSecret, encryptSecret, lastFour } from "../settings/crypto.js";
import { aiSettingsLock, assertAiWriteAllowed } from "../settings/ai-lock.js";
import {
  API,
  METADATA_KEY,
  OPERATION_KEY,
  SoclaasError,
  fingerprint,
  isSoclaas,
  parseMetadata,
  parseOperation,
  type Credential,
  type ReplacementStore,
} from "./model.js";

type Reader = Pick<typeof db, "select">;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
const baseNames = ["LLM_BASE_URL", "SOCLAAS_BASE_URL"];
const keyNames = ["LLM_API_KEY", "SOCLAAS_API_KEY"];
const modelNames = ["LLM_MODEL", "SOCLAAS_MODEL"];
const fallbackNames = ["LLM_FALLBACK_MODEL", "SOCLAAS_FALLBACK_MODEL"];

export function replacementStore(botToken: () => string): ReplacementStore {
  async function credential(reader: Reader): Promise<Credential> {
    const values = await reader
      .select()
      .from(botSettings)
      .where(
        inArray(botSettings.key, [
          ...baseNames,
          ...modelNames,
          ...fallbackNames,
        ]),
      );
    const secrets = await reader
      .select()
      .from(botSecrets)
      .where(inArray(botSecrets.key, keyNames));
    const readValue = (names: string[]) =>
      names
        .map((name) => values.find((row) => row.key === name)?.value.trim())
        .find(Boolean) ||
      names.map((name) => process.env[name]?.trim()).find(Boolean) ||
      "";
    let key = "";
    for (const name of keyNames) {
      const row = secrets.find((secret) => secret.key === name);
      if (!row) continue;
      const plain = decryptSecret(row.ciphertext, botToken());
      if (!plain)
        throw new SoclaasError(
          "The saved AI credential cannot be decrypted. Review Settings.",
        );
      if (plain.trim()) {
        key = plain.trim();
        break;
      }
    }
    key ||=
      keyNames.map((name) => process.env[name]?.trim()).find(Boolean) || "";
    return {
      key,
      baseURL: readValue(baseNames),
      models: [
        ...new Set(
          [readValue(modelNames), readValue(fallbackNames)].filter(Boolean),
        ),
      ],
    };
  }
  async function put(tx: Tx, key: string, value: string) {
    await tx
      .insert(botSettings)
      .values({ key, value })
      .onConflictDoUpdate({
        target: botSettings.key,
        set: { value, updatedAt: new Date() },
      });
  }
  async function saveKey(tx: Tx, key: string) {
    const secret = {
      ciphertext: encryptSecret(key, botToken()),
      lastFour: lastFour(key),
    };
    await tx
      .insert(botSecrets)
      .values({ key: "LLM_API_KEY", ...secret })
      .onConflictDoUpdate({
        target: botSecrets.key,
        set: { ...secret, updatedAt: new Date() },
      });
  }
  return {
    async read() {
      const active = await credential(db);
      const values = await db
        .select()
        .from(botSettings)
        .where(inArray(botSettings.key, [OPERATION_KEY, METADATA_KEY]));
      const rawOperation =
        values.find((row) => row.key === OPERATION_KEY)?.value ?? null;
      const rawMetadata =
        values.find((row) => row.key === METADATA_KEY)?.value ?? null;
      return {
        active,
        rawOperation,
        operation: parseOperation(rawOperation),
        rawMetadata,
        metadata: parseMetadata(rawMetadata),
      };
    },
    async casOperation(before, after) {
      return db.transaction(async (tx) => {
        if (after.phase === "cleaning" || after.phase === "starting") {
          await aiSettingsLock(tx);
          const active = await credential(tx);
          if (after.phase === "starting") {
            await assertAiWriteAllowed(tx);
            if (
              !isSoclaas(active.baseURL) ||
              fingerprint(active) !== after.baseline
            )
              return false;
          } else if (
            fingerprint({ key: active.key, baseURL: API }) ===
              after.candidateFingerprint ||
            after.candidateFingerprint === after.baseline
          )
            return false;
        }
        const value = JSON.stringify(after);
        const rows =
          before === null
            ? await tx
                .insert(botSettings)
                .values({ key: OPERATION_KEY, value })
                .onConflictDoNothing()
                .returning({ key: botSettings.key })
            : await tx
                .update(botSettings)
                .set({ value, updatedAt: new Date() })
                .where(
                  and(
                    eq(botSettings.key, OPERATION_KEY),
                    eq(botSettings.value, before),
                  ),
                )
                .returning({ key: botSettings.key });
        return rows.length === 1;
      });
    },
    async casMetadata(before, after, expected) {
      return db.transaction(async (tx) => {
        await aiSettingsLock(tx);
        if (fingerprint(await credential(tx)) !== expected) return false;
        const value = JSON.stringify(after);
        const rows =
          before === null
            ? await tx
                .insert(botSettings)
                .values({ key: METADATA_KEY, value })
                .onConflictDoNothing()
                .returning({ key: botSettings.key })
            : await tx
                .update(botSettings)
                .set({ value, updatedAt: new Date() })
                .where(
                  and(
                    eq(botSettings.key, METADATA_KEY),
                    eq(botSettings.value, before),
                  ),
                )
                .returning({ key: botSettings.key });
        return rows.length === 1;
      });
    },
    async promote(before, after, expected, key, metadata) {
      return db.transaction(async (tx) => {
        await aiSettingsLock(tx);
        await assertAiWriteAllowed(tx);
        const [operation] = await tx
          .select()
          .from(botSettings)
          .where(eq(botSettings.key, OPERATION_KEY))
          .for("update");
        if (operation?.value !== before) return false;
        const current = await credential(tx);
        if (
          !isSoclaas(current.baseURL) ||
          fingerprint(current) !== expected ||
          !after.candidateExpiry ||
          Date.parse(after.candidateExpiry) <= Date.now() ||
          JSON.stringify(current.models) !==
            JSON.stringify(after.validatedModels)
        )
          return false;
        await saveKey(tx, key);
        await put(tx, METADATA_KEY, JSON.stringify(metadata));
        await put(tx, OPERATION_KEY, JSON.stringify(after));
        await tx.insert(settingsAudit).values({
          key: "LLM_API_KEY",
          action: "owner activated validated SoCLaaS candidate",
        });
        return true;
      });
    },
    async restore(before, expected, key, metadata, models) {
      return db.transaction(async (tx) => {
        await aiSettingsLock(tx);
        await assertAiWriteAllowed(tx);
        const [row] = await tx
          .select()
          .from(botSettings)
          .where(eq(botSettings.key, METADATA_KEY))
          .for("update");
        const [operationRow] = await tx
          .select()
          .from(botSettings)
          .where(eq(botSettings.key, OPERATION_KEY))
          .for("update");
        const operation = parseOperation(operationRow?.value ?? null);
        if (
          operation &&
          !["activated", "rolled-back", "discarded"].includes(operation.phase)
        )
          return false;
        const current = await credential(tx);
        if (
          row?.value !== before ||
          !isSoclaas(current.baseURL) ||
          fingerprint(current) !== expected ||
          JSON.stringify(current.models) !== JSON.stringify(models)
        )
          return false;
        await saveKey(tx, key);
        await put(tx, METADATA_KEY, JSON.stringify(metadata));
        if (operation)
          await put(
            tx,
            OPERATION_KEY,
            JSON.stringify({
              ...operation,
              phase: "rolled-back",
              error: undefined,
            }),
          );
        await tx.insert(settingsAudit).values({
          key: "LLM_API_KEY",
          action: "owner restored previous SoCLaaS credential",
        });
        return true;
      });
    },
  };
}
