import { describe, expect, it, vi } from "vitest";
import { callCalendarTool } from "../src/calendar/mcp.js";

// Tool results can still arrive as SSE on Google's stateless transport.
function fakeServer(toolReply: unknown) {
  return vi.fn<typeof fetch>(async (_url, init) => {
    const message = JSON.parse(String(init?.body));
    return new Response(
      `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: toolReply })}\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
  });
}

describe("calling Google's Calendar MCP server", () => {
  it.each([
    ["Action canceled. The user declined the confirmation request.", true],
    ["Could not finish event 'user declined' after a response error.", false],
  ])(
    "only marks a documented denial as non-execution: %s",
    async (message, notExecuted) => {
      const server = fakeServer({
        resultType: "complete",
        isError: true,
        content: [{ type: "text", text: message }],
      });
      const error = await callCalendarTool(
        "create_event",
        {},
        "fixture-access",
        server,
      ).catch((failure: unknown) => failure);
      expect(error).toHaveProperty("notExecuted", notExecuted);
    },
  );
  it.each([
    "list_events",
    "get_event",
    "create_event",
    "update_event",
    "delete_event",
  ])("binds the routing headers to the actual %s call", async (name) => {
    const server = fakeServer({ resultType: "complete", content: [] });
    await callCalendarTool(name, {}, "test-access", server);
    expect(server).toHaveBeenCalledTimes(1);
    const [, init] = server.mock.calls[0];
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body));
    expect(headers.get("MCP-Method")).toBe(body.method);
    expect(headers.get("MCP-Name")).toBe(body.params.name);
    expect(headers.get("MCP-Name")).toBe(name);
  });

  it("uses Google's stateless 2026 protocol without an initialize session", async () => {
    // Live Google response on 14 Dec 2026: missing routing headers are
    // rejected with -32020 before authentication, even on anonymous reads.
    const server = vi.fn<typeof fetch>(async (_url, init) => {
      const message = JSON.parse(String(init?.body));
      const headers = new Headers(init?.headers);
      const meta = message.params?._meta;
      if (
        message.method !== "tools/call" ||
        headers.get("MCP-Protocol-Version") !== "2026-07-28" ||
        headers.get("MCP-Method") !== message.method ||
        headers.get("MCP-Name") !== message.params.name ||
        meta?.["io.modelcontextprotocol/protocolVersion"] !== "2026-07-28" ||
        meta?.["io.modelcontextprotocol/clientInfo"]?.name !== "nushelper" ||
        !meta?.["io.modelcontextprotocol/clientCapabilities"]
      ) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32020, message: "Header mismatch" },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            resultType: "complete",
            structuredContent: { events: [] },
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    });
    await expect(
      callCalendarTool("list_events", { pageSize: 5 }, "access-1", server),
    ).resolves.toMatchObject({ structuredContent: { events: [] } });
    expect(server).toHaveBeenCalledTimes(1);
  });

  it("reads a streamed tool result and sends credentials only in headers", async () => {
    const server = fakeServer({
      content: [{ type: "text", text: '{"events":[{"summary":"Lecture"}]}' }],
    });
    const result = await callCalendarTool(
      "list_events",
      { pageSize: 5 },
      "access-1",
      server,
    );
    expect(result.content?.[0].text).toContain("Lecture");
    const calls = server.mock.calls.map(([, init]) => ({
      body: JSON.parse(String(init?.body)),
      headers: init?.headers as Record<string, string>,
    }));
    expect(calls.map((call) => call.body.method)).toEqual(["tools/call"]);
    expect(calls[0].body.params).toEqual({
      name: "list_events",
      arguments: { pageSize: 5 },
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": {
          name: "nushelper",
          version: "1",
        },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    });
    expect(calls[0].headers.Authorization).toBe("Bearer access-1");
    expect(calls[0].headers["Mcp-Session-Id"]).toBeUndefined();
    expect(JSON.stringify(calls[0].body)).not.toContain("access-1");
  });

  it("turns refusals into plain messages without the token", async () => {
    await expect(
      callCalendarTool(
        "list_events",
        {},
        "secret-token",
        fakeServer({
          isError: true,
          content: [{ type: "text", text: "Not found" }],
        }),
      ),
    ).rejects.toThrow("Google Calendar couldn't do that: Not found");
    const refused = vi.fn<typeof fetch>(
      async () => new Response("", { status: 401 }),
    );
    await expect(
      callCalendarTool("list_events", {}, "secret-token", refused),
    ).rejects.toThrow("Connect Google again in Settings");
    const offline = vi.fn<typeof fetch>(async () => {
      throw new TypeError("fetch failed: Bearer secret-token");
    });
    const error = await callCalendarTool(
      "list_events",
      {},
      "secret-token",
      offline,
    ).catch((failure: Error) => failure);
    expect(String(error)).not.toContain("secret-token");
  });

  it.each([false, true])(
    "explains Google's approval requirement without executing a retry (HTTP error: %s)",
    async (httpError) => {
      const server = vi.fn<typeof fetch>(
        async () =>
          new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              error: {
                code: -32021,
                message: "Sensitive upstream detail: secret-token",
                data: { requiredCapabilities: { elicitation: { form: {} } } },
              },
            }),
            {
              status: httpError ? 400 : 200,
              headers: { "content-type": "application/json" },
            },
          ),
      );
      const error = await callCalendarTool(
        "create_event",
        {},
        "secret-token",
        server,
      ).catch((failure: Error) => failure);
      expect(String(error)).toContain("additional approval");
      expect(String(error)).not.toContain("secret-token");
      expect(server).toHaveBeenCalledTimes(1);
    },
  );

  it("does not accept a server approval challenge on the user's behalf", async () => {
    const server = fakeServer({
      resultType: "input_required",
      requestState: "opaque-state",
      inputRequests: {
        approval_choice: {
          method: "elicitation/create",
          params: { mode: "form" },
        },
      },
    });
    await expect(
      callCalendarTool("create_event", {}, "access-1", server),
    ).rejects.toThrow("additional approval");
    expect(server).toHaveBeenCalledTimes(1);
  });

  it.each([
    [-32020, "request headers"],
    [-32022, "protocol version"],
  ])(
    "explains transport error %s without exposing upstream data or replaying a write",
    async (code, explanation) => {
      const server = vi.fn<typeof fetch>(
        async () =>
          new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              error: {
                code,
                message:
                  "Upstream detail with Bearer secret-token and personal data",
              },
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          ),
      );
      const error = await callCalendarTool(
        "create_event",
        {},
        "secret-token",
        server,
      ).catch((failure: Error) => failure);
      expect(String(error)).toContain(explanation);
      expect(String(error)).not.toMatch(/secret-token|personal data/);
      expect(server).toHaveBeenCalledTimes(1);
    },
  );

  it.each([400, 403, 429, 500])(
    "keeps HTTP %s failures private and never replays a write",
    async (status) => {
      const server = vi.fn<typeof fetch>(
        async () =>
          new Response(
            "Upstream body with Bearer secret-token and personal details",
            { status },
          ),
      );
      const error = await callCalendarTool(
        "create_event",
        {},
        "secret-token",
        server,
      ).catch((failure: Error) => failure);
      expect(String(error)).not.toMatch(/secret-token|personal details/);
      expect(server).toHaveBeenCalledTimes(1);
      if (status === 403) expect(String(error)).toContain("permission");
      if (status === 429 || status === 500)
        expect(String(error)).toContain("temporarily unavailable");
    },
  );

  it("distinguishes policy blocks from sign-in failures without echoing tool error text", async () => {
    const server = fakeServer({
      resultType: "complete",
      isError: true,
      content: [{ type: "text", text: "private details secret-token" }],
      _meta: {
        "google.com/error": {
          status: "FAILED_PRECONDITION",
          details: [{ reason: "AdminPolicyBlock" }],
        },
      },
    });
    const error = await callCalendarTool(
      "create_event",
      {},
      "secret-token",
      server,
    ).catch((failure: Error) => failure);
    expect(String(error)).toContain("administrator policy");
    expect(String(error)).not.toMatch(
      /private details|secret-token|Connect Google/,
    );
  });

  it("does not expose malformed replies or treat them as successful writes", async () => {
    const server = vi.fn<typeof fetch>(
      async () =>
        new Response("secret-token", {
          headers: { "content-type": "application/json" },
        }),
    );
    await expect(
      callCalendarTool("create_event", {}, "secret-token", server),
    ).rejects.toThrow("no usable reply");
    expect(server).toHaveBeenCalledTimes(1);
  });
});
