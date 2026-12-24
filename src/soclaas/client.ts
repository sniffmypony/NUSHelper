import {
  API,
  PORTAL,
  SoclaasError,
  expiry,
  type Claim,
  type PortalClient,
  type SetupGrant,
} from "./model.js";

type Payload = Record<string, unknown>;

// Fixed origins, no redirects, bounded bodies, no SDK retries or raw provider
// errors. The fetch dependency is replaced by fixtures in all local tests.
export function soclaasClient(fetcher: typeof fetch = fetch): PortalClient {
  async function request(
    url: string,
    method: "GET" | "POST",
    body?: Payload,
    key?: string,
  ) {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (body) headers["Content-Type"] = "application/json";
    if (key) headers.Authorization = `Bearer ${key}`;
    let response: Response;
    try {
      response = await fetcher(url, {
        method,
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new SoclaasError(
        "SoCLaaS did not return a confirmed response. Review the operation before retrying.",
      );
    }
    const reader = response.body?.getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    try {
      if (reader)
        for (;;) {
          const item = await reader.read();
          if (item.done) break;
          size += item.value.length;
          if (size > 1_048_576) {
            await reader.cancel();
            throw new Error();
          }
          parts.push(item.value);
        }
      const text = Buffer.concat(parts).toString("utf8");
      return {
        status: response.status,
        data: (text ? JSON.parse(text) : {}) as Payload,
      };
    } catch {
      throw new SoclaasError(
        "SoCLaaS returned an unreadable response. Review the operation before retrying.",
      );
    }
  }
  return {
    async start(): Promise<SetupGrant> {
      const { status, data } = await request(
        `${PORTAL}/client-setup/start`,
        "POST",
        {},
      );
      if (status !== 201)
        throw new SoclaasError(
          "The pairing request was not confirmed. Review the portal before starting another.",
        );
      let url: URL;
      try {
        url = new URL(String(data.url));
      } catch {
        throw new SoclaasError(
          "The portal returned an invalid approval address.",
        );
      }
      if (
        url.origin !== PORTAL ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        typeof data.token !== "string" ||
        data.token.length < 8 ||
        data.token.length > 8192 ||
        typeof data.code !== "string" ||
        !data.code ||
        data.code.length > 100 ||
        typeof data.expires_in !== "number" ||
        !Number.isFinite(data.expires_in) ||
        data.expires_in <= 0 ||
        data.expires_in > 3600 ||
        typeof data.interval !== "number" ||
        !Number.isFinite(data.interval) ||
        data.interval < 0 ||
        data.interval > 3600
      )
        throw new SoclaasError(
          "The portal returned unexpected pairing details. Review the operation.",
        );
      return {
        token: data.token,
        code: data.code,
        url: url.href,
        expiresIn: data.expires_in,
        intervalMs: Math.max(5000, data.interval * 1000),
      };
    },
    async claim(token): Promise<Claim> {
      const { status, data } = await request(
        `${PORTAL}/client-setup/claim`,
        "POST",
        { token },
      );
      if (status === 202) return { status: "pending" };
      if (status === 429) return { status: "slow-down" };
      if (
        status !== 200 ||
        typeof data.api_key !== "string" ||
        data.api_key.length < 8 ||
        data.api_key.length > 4096 ||
        /\s/.test(data.api_key) ||
        (data.base_url !== API && data.base_url !== `${API}/`)
      )
        throw new SoclaasError(
          "The key claim was not confirmed. Review the portal; no replacement request will be repeated.",
        );
      // Optional metadata is trusted only from the pinned HTTPS provider.
      let expiresAt: string | undefined;
      // Preserve the one-time key even if optional metadata changes format.
      // Missing/unreadable expiry then requires an explicit owner confirmation.
      try {
        if (typeof data.expires_at === "string")
          expiresAt = expiry(data.expires_at);
      } catch {
        /* Confirm in Settings. */
      }
      return {
        status: "claimed",
        key: data.api_key,
        expiresAt,
        ...(typeof data.key_id === "number" &&
        Number.isSafeInteger(data.key_id) &&
        data.key_id > 0
          ? { keyId: String(data.key_id) }
          : {}),
      };
    },
    async validate(key, models) {
      const { status, data } = await request(
        `${API}/models`,
        "GET",
        undefined,
        key,
      );
      if (status !== 200 || !Array.isArray(data.data) || !data.data.length)
        throw new SoclaasError(
          status === 401
            ? "The candidate key is invalid, expired or revoked."
            : status === 403
              ? "SoCLaaS denied access. Check project policy or funding; no new key was requested."
              : "The candidate could not be validated. The active key was not changed.",
        );
      const ids = new Set(
        data.data.flatMap((item) =>
          typeof item?.id === "string" ? [item.id] : [],
        ),
      );
      if (!ids.size)
        throw new SoclaasError("SoCLaaS returned no usable model identifiers.");
      return {
        count: ids.size,
        missing: models.filter((model) => !ids.has(model)),
      };
    },
    async revoke(key) {
      const result = await request(`${PORTAL}/api-key/revoke`, "POST", {}, key);
      if (result.status !== 200 && result.status !== 204)
        throw new SoclaasError(
          "Candidate cleanup was not confirmed. Review that key in the portal.",
        );
    },
    async revoked(key) {
      return (
        (await request(`${API}/models`, "GET", undefined, key)).status === 401
      );
    },
  };
}
