import { DateTime } from "luxon";
import { telegramBotToken } from "../env.js";
import { forgetLoadedSettings, refreshSettings } from "../settings/runtime.js";
import { settingsStore } from "../settings/store.js";
import { sendToTopic } from "../topics.js";
import { canvasRenewalStore } from "./renewal-store.js";
import {
  renewCanvasToken,
  renewalStatus,
  type RenewalResult,
} from "./token-renewal.js";

export const canvasRenewal = {
  async status() {
    return renewalStatus(await canvasRenewalStore(telegramBotToken).read());
  },
  async check(): Promise<RenewalResult> {
    const result = await renewCanvasToken(canvasRenewalStore(telegramBotToken));
    if (result.status === "renewed") {
      forgetLoadedSettings();
      await refreshSettings();
    }
    return result;
  },
};

export async function scheduledCanvasRenewal(): Promise<void> {
  let result: RenewalResult;
  try {
    result = await canvasRenewal.check();
  } catch (error) {
    console.error(
      `Canvas token renewal failed (${error instanceof Error ? error.name : typeof error})`,
    );
    result = {
      status: "error",
      message:
        "The encrypted renewal state could not be read or saved. The previous token was not revoked.",
    };
  }
  if (!["renewed", "error", "blocked", "uncertain"].includes(result.status))
    return;
  const day = DateTime.now().setZone("Asia/Singapore").toISODate();
  const notice = `${day}:${result.status}:${result.message}`;
  const values = await settingsStore.values();
  if (values.get("CANVAS_RENEWAL_NOTICE")?.value === notice) return;
  const expiration = result.expiresAt
    ? DateTime.fromISO(result.expiresAt)
        .setZone("Asia/Singapore")
        .toFormat("d LLL yyyy, HH:mm")
    : null;
  await sendToTopic(
    "planner",
    [
      result.status === "renewed"
        ? "Canvas access renewed ✅"
        : "⚠️ Canvas token renewal needs attention",
      result.message,
      ...(expiration ? [`Expires: ${expiration}`] : []),
      ...(result.purpose ? [`Canvas token purpose: ${result.purpose}`] : []),
      ...(result.status !== "renewed"
        ? ["See Settings → School → Canvas renewal."]
        : []),
    ].join("\n"),
  );
  await settingsStore.setValue("CANVAS_RENEWAL_NOTICE", notice);
}
