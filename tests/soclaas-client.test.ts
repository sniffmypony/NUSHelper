import { describe, expect, it, vi } from "vitest";
import { soclaasClient } from "../src/soclaas/client.js";
import { API, PORTAL } from "../src/soclaas/model.js";

function fixture(...responses: Response[]) {
  const fetcher = vi.fn<typeof fetch>();
  for (const response of responses) fetcher.mockResolvedValueOnce(response);
  return { client: soclaasClient(fetcher), fetcher };
}
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status });
const grant = {
  url: `${PORTAL}/client-setup`,
  token: "fixture-claim-token",
  code: "ABCD-EFGH",
  expires_in: 300,
  interval: 1,
};

describe("SoCLaaS HTTPS adapter (mock fetch only)", () => {
  it("pins origins, disables redirects and retry, enforces minimum polling, and keeps bearer keys out of URLs", async () => {
    const { client, fetcher } = fixture(
      json(201, grant),
      json(202, {}),
      json(429, {}),
      json(200, { api_key: "fixture-key-1234", base_url: API }),
      json(200, { data: [{ id: "main" }] }),
      json(200, {}),
      json(401, {}),
    );
    expect(await client.start()).toMatchObject({
      intervalMs: 5000,
      expiresIn: 300,
    });
    expect(await client.claim(grant.token)).toEqual({ status: "pending" });
    expect(await client.claim(grant.token)).toEqual({ status: "slow-down" });
    expect(await client.claim(grant.token)).toMatchObject({
      status: "claimed",
      key: "fixture-key-1234",
    });
    expect(
      await client.validate("fixture-key-1234", ["main", "fallback"]),
    ).toEqual({ count: 1, missing: ["fallback"] });
    await client.revoke("fixture-key-1234");
    expect(await client.revoked("fixture-key-1234")).toBe(true);
    expect(fetcher.mock.calls.map((c) => c[0])).toEqual([
      `${PORTAL}/client-setup/start`,
      `${PORTAL}/client-setup/claim`,
      `${PORTAL}/client-setup/claim`,
      `${PORTAL}/client-setup/claim`,
      `${API}/models`,
      `${PORTAL}/api-key/revoke`,
      `${API}/models`,
    ]);
    for (const [, init] of fetcher.mock.calls) {
      expect(init?.redirect).toBe("error");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    }
    expect(fetcher.mock.calls[4][1]?.headers).toMatchObject({
      Authorization: "Bearer fixture-key-1234",
    });
  });

  it.each([
    "https://soclaas-portal.comp.nus.edu.sg.evil.example/setup",
    "http://soclaas-portal.comp.nus.edu.sg/setup",
    `${PORTAL}/setup?token=secret`,
    `https://user:pass@soclaas-portal.comp.nus.edu.sg/setup`,
  ])("rejects unexpected approval address %s", async (url) => {
    const { client, fetcher } = fixture(json(201, { ...grant, url }));
    await expect(client.start()).rejects.toThrow("unexpected pairing");
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("captures a one-time key even when optional expiry has an unknown format", async () => {
    const { client } = fixture(
      json(200, {
        api_key: "fixture-candidate-key",
        base_url: API,
        expires_at: "new-format",
        key_id: 1592,
      }),
    );
    expect(await client.claim("fixture-token")).toEqual({
      status: "claimed",
      key: "fixture-candidate-key",
      keyId: "1592",
      expiresAt: undefined,
    });
  });

  it("rejects unexpected API addresses and empty model identifiers", async () => {
    const { client } = fixture(
      json(200, {
        api_key: "fixture-candidate-key",
        base_url: "https://evil.example",
      }),
      json(200, { data: [{}] }),
    );
    await expect(client.claim("fixture-token")).rejects.toThrow(
      "not confirmed",
    );
    await expect(client.validate("fixture-key", [])).rejects.toThrow(
      "no usable",
    );
  });

  it("bounds response bodies and suppresses raw provider/transport errors", async () => {
    const { client, fetcher } = fixture(
      new Response("fixture-sensitive-response", { status: 500 }),
      new Response("x".repeat(1_048_577)),
    );
    await expect(client.start()).rejects.toThrow("unreadable response");
    await expect(client.start()).rejects.toThrow("unreadable response");
    fetcher.mockRejectedValueOnce(new Error("Bearer fixture-sensitive-key"));
    await expect(client.start()).rejects.toThrow("confirmed response");
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});
