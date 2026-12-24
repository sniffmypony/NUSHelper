import type { VercelRequest, VercelResponse } from "@vercel/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import handler from "../api/soclaas-connectivity.js";
import { probeSoclaasConnectivity } from "../src/soclaas/connectivity.js";
import { PORTAL } from "../src/soclaas/model.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("preview-only read-only portal connectivity", () => {
  it("uses only fixed anonymous GET/OPTIONS routes, never follows redirects or returns provider state", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response("fixture-private-page", {
          status: 302,
          headers: {
            Location: "/login?state=fixture-private-state",
            "Set-Cookie": "fixture-private-cookie",
          },
        }),
      )
      .mockResolvedValueOnce(
        new Response("fixture-response", {
          status: 200,
          headers: { Allow: "POST, OPTIONS, fixture-private-token" },
        }),
      )
      .mockResolvedValueOnce(new Response("fixture-response", { status: 405 }));
    const result = await probeSoclaasConnectivity(fetcher);
    expect(result.checks.map((c) => ("status" in c ? c.status : null))).toEqual(
      [302, 200, 405],
    );
    expect(result.checks[1]).toMatchObject({ allow: ["POST", "OPTIONS"] });
    expect(
      fetcher.mock.calls.map(([url, init]) => [url, init?.method]),
    ).toEqual([
      [`${PORTAL}/`, "GET"],
      [`${PORTAL}/client-setup/start`, "OPTIONS"],
      [`${PORTAL}/client-setup/claim`, "OPTIONS"],
    ]);
    for (const [, init] of fetcher.mock.calls) {
      expect(init).toMatchObject({ credentials: "omit", redirect: "manual" });
      expect(init?.headers).toEqual({ Accept: "text/html, application/json" });
      expect(init?.body).toBeUndefined();
    }
    expect(JSON.stringify(result)).not.toContain("fixture-private");
  });

  it("reports transport failures without raw error text", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(
        new DOMException("fixture-sensitive-error", "TimeoutError"),
      )
      .mockRejectedValue(new Error("fixture-sensitive-error"));
    const result = await probeSoclaasConnectivity(fetcher);
    expect(result.checks[0]).toMatchObject({
      responded: false,
      failure: "timeout",
    });
    expect(result.checks[1]).toMatchObject({
      responded: false,
      failure: "network-or-tls-error",
    });
    expect(JSON.stringify(result)).not.toContain("fixture-sensitive");
  });

  it("remains closed outside preview and rejects mutations without making any requests", async () => {
    const fetcher = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetcher);
    const res = {
      setHeader: vi.fn(),
      status: vi.fn().mockReturnThis(),
      end: vi.fn(),
      json: vi.fn(),
    };
    for (const environment of ["production", "development", ""]) {
      vi.stubEnv("VERCEL_ENV", environment);
      await handler(
        { method: "GET" } as VercelRequest,
        res as unknown as VercelResponse,
      );
      expect(res.status).toHaveBeenLastCalledWith(404);
    }
    vi.stubEnv("VERCEL_ENV", "preview");
    await handler(
      { method: "POST" } as VercelRequest,
      res as unknown as VercelResponse,
    );
    expect(res.status).toHaveBeenLastCalledWith(405);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
