import { createHmac } from "node:crypto";
import { optionalEnv, telegramBotToken, telegramOwnerId } from "../env.js";
import { googleAccessToken } from "../google-oauth.js";
import { encryptedApprovalStore } from "./approval-store.js";
import { googleApprovals } from "./approvals.js";
import { calendarId } from "./config.js";
import { resumeCalendarApproval } from "./approval-resume.js";
import { calendarStore } from "./store.js";

function connection() {
  const clientId = optionalEnv("GOOGLE_OAUTH_CLIENT_ID");
  const clientSecret = optionalEnv("GOOGLE_OAUTH_CLIENT_SECRET");
  const refreshToken = optionalEnv("GOOGLE_OAUTH_REFRESH_TOKEN");
  if (!clientId || !clientSecret || !refreshToken)
    throw new Error("Connect Google first.");
  return { clientId, clientSecret, refreshToken };
}

const accessToken = () => googleAccessToken(connection());

export const calendarApprovals = googleApprovals({
  store: encryptedApprovalStore(telegramBotToken),
  ownerId: telegramOwnerId,
  // Bind approvals to the effective encrypted Settings overrides too.
  binding: () =>
    createHmac("sha256", telegramBotToken())
      .update(
        JSON.stringify({
          ...connection(),
          calendarId: calendarId(),
          agent: "nushelper:1",
        }),
      )
      .digest("hex"),
  accessToken,
  async validateOperation(operationId, ownerId) {
    const row = await calendarStore.getPending(operationId, ownerId);
    if (
      !row ||
      row.expiresAt.getTime() <= Date.now() ||
      !["pending", "processing", "failed"].includes(row.status)
    )
      throw new Error(
        "This event preview expired or was cancelled. Send the event again.",
      );
    return row.expiresAt.getTime();
  },
  resumeOperation: (record, execute) =>
    resumeCalendarApproval(calendarStore, record, execute),
});
