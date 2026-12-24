import { llmConfig, optionalEnv, telegramBotToken } from "../env.js";
import { decryptSecret, encryptSecret } from "../settings/crypto.js";
import { forgetLoadedSettings, refreshSettings } from "../settings/runtime.js";
import { sendToTopic } from "../topics.js";
import { soclaasClient } from "./client.js";
import { fingerprint, isSoclaas, SoclaasError } from "./model.js";
import { createReplacement } from "./replacement.js";
import { replacementStore } from "./store.js";

const client = soclaasClient();
const store = replacementStore(telegramBotToken);

export const soclaasReplacement = createReplacement({
  store,
  client,
  seal: (value) => encryptSecret(value, telegramBotToken()),
  open: (value) => decryptSecret(value, telegramBotToken()),
  // Explicit deployment gate. Local tests inject this dependency instead;
  // importing the module or running monitoring never starts pairing.
  enabled: () => process.env.SOCLAAS_PAIRING_ENABLED === "true",
  async changed() {
    forgetLoadedSettings();
    await refreshSettings();
    const expected = await store.read();
    const current = llmConfig();
    if (
      fingerprint({ key: current.apiKey, baseURL: current.baseURL }) !==
      fingerprint(expected.active)
    )
      throw new SoclaasError(
        "The saved credential has not loaded into this runtime yet.",
      );
    const check = await client.validate(current.apiKey, expected.active.models);
    if (check.missing.length)
      throw new SoclaasError(
        "The active key does not list every configured model.",
      );
  },
});

export async function validateManualAiKey(key: string): Promise<void> {
  const base = optionalEnv("LLM_BASE_URL", "SOCLAAS_BASE_URL") ?? "";
  if (!isSoclaas(base)) return;
  const models = [
    optionalEnv("LLM_MODEL", "SOCLAAS_MODEL"),
    optionalEnv("LLM_FALLBACK_MODEL", "SOCLAAS_FALLBACK_MODEL"),
  ].filter((value): value is string => Boolean(value));
  const result = await client.validate(key, models);
  if (result.missing.length)
    throw new SoclaasError(
      "A configured model is absent from discovery. Verify its access before replacing the key.",
    );
}

export async function scheduledSoclaasCheck(): Promise<void> {
  try {
    await soclaasReplacement.monitor((text) =>
      sendToTopic(
        "planner",
        `${text}${process.env.WEB_URL ? `\nSettings: ${process.env.WEB_URL.replace(/\/+$/, "")}/settings` : ""}`,
      ),
    );
  } catch (error) {
    const type = error instanceof Error ? error.name : typeof error;
    console.error(`SoCLaaS replacement/expiry check failed (${type})`);
  }
}
