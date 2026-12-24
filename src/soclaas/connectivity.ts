import { PORTAL } from "./model.js";

// Transport/route checks only. Never send a cookie, bearer token or POST,
// follow a login redirect, or return response bodies/headers containing state.
const targets = [
  { path: "/", method: "GET" },
  { path: "/client-setup/start", method: "OPTIONS" },
  { path: "/client-setup/claim", method: "OPTIONS" },
] as const;

export async function probeSoclaasConnectivity(fetcher: typeof fetch = fetch) {
  const checks = [];
  for (const target of targets) {
    const startedAt = Date.now();
    try {
      const response = await fetcher(`${PORTAL}${target.path}`, {
        method: target.method,
        redirect: "manual",
        credentials: "omit",
        headers: { Accept: "text/html, application/json" },
        signal: AbortSignal.timeout(10_000),
      });
      await response.body?.cancel();
      // Limit Allow to known HTTP verbs; no arbitrary provider text is echoed.
      const allow = (response.headers.get("allow") ?? "")
        .split(",")
        .map((value) => value.trim().toUpperCase())
        .filter((value) => ["GET", "HEAD", "OPTIONS", "POST"].includes(value));
      checks.push({
        ...target,
        responded: true,
        status: response.status,
        allow,
        elapsedMs: Date.now() - startedAt,
      });
    } catch (error) {
      checks.push({
        ...target,
        responded: false,
        failure:
          error instanceof Error &&
          ["TimeoutError", "AbortError"].includes(error.name)
            ? "timeout"
            : "network-or-tls-error",
        elapsedMs: Date.now() - startedAt,
      });
    }
  }
  return {
    checkedAt: new Date().toISOString(),
    origin: PORTAL,
    checks,
    limitation:
      "Anonymous transport and HTTP route checks only. Login, project permissions, OTP, issuance and claim delivery were not tested.",
  };
}
