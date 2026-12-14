// Google's Workspace servers use stateless HTTP, not initialize sessions.
// Each call carries its protocol/client metadata. Replies may be JSON or SSE.
// https://developers.google.com/workspace/guides/mcp-elicitation
// Signed in as the owner (google-oauth.ts); never expose upstream error bodies.

export const CALENDAR_MCP_URL = "https://calendarmcp.googleapis.com/mcp/v1";
const PROTOCOL_VERSION = "2026-07-28";

type Fetch = typeof fetch;

export interface ToolResult {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
  resultType?: "complete" | "input_required";
  _meta?: Record<string, unknown>;
  inputRequests?: unknown;
  requestState?: unknown;
}

export interface ApprovalForm {
  id: string;
  message: string;
  fields: Array<{
    name: string;
    title: string;
    choices: Array<{ value: string; label: string }>;
  }>;
}

export interface CalendarChallenge {
  requestState: string;
  forms: ApprovalForm[];
}

export interface CalendarToolOptions {
  onApproval?: (challenge: CalendarChallenge) => Promise<never>;
  continuation?: {
    requestState: string;
    inputResponses: Record<string, unknown>;
  };
}

// A confirmed non-execution: Google paused the call and its challenge has
// been durably saved. This is different from an uncertain network failure.
export class CalendarApprovalRequired extends Error {
  constructor(readonly toolName?: string) {
    super(
      "Google calendar access needs approval. Open the NUSHelper website → Settings → Assistant's calendar access to review it. This action has not run yet.",
    );
    this.name = "CalendarApprovalRequired";
  }

  get readOnly(): boolean {
    return [
      "list_events",
      "get_event",
      "list_calendars",
      "get_calendar",
    ].includes(this.toolName ?? "");
  }
}

export function calendarChallenge(result: ToolResult): CalendarChallenge {
  const requests = result.inputRequests;
  const fail = () =>
    new CalendarMcpError(
      "Google requested an unsupported approval form. The calendar action was not executed.",
    );
  if (
    typeof result.requestState !== "string" ||
    !result.requestState ||
    !requests ||
    typeof requests !== "object" ||
    Array.isArray(requests)
  )
    throw fail();
  const forms: ApprovalForm[] = [];
  for (const [id, raw] of Object.entries(requests)) {
    const request = raw as {
      method?: string;
      params?: {
        mode?: string;
        message?: string;
        requestedSchema?: {
          type?: string;
          required?: unknown;
          properties?: Record<
            string,
            {
              type?: string;
              title?: string;
              enum?: unknown;
              enumNames?: unknown;
            }
          >;
        };
      };
    };
    const params = request?.params;
    const schema = params?.requestedSchema;
    if (
      request?.method !== "elicitation/create" ||
      params?.mode !== "form" ||
      typeof params.message !== "string" ||
      schema?.type !== "object" ||
      !schema.properties ||
      !Array.isArray(schema.required)
    )
      throw fail();
    const fields: ApprovalForm["fields"] = [];
    for (const [name, field] of Object.entries(schema.properties)) {
      if (
        field.type !== "string" ||
        !Array.isArray(field.enum) ||
        !field.enum.length ||
        field.enum.some((value) => typeof value !== "string" || !value) ||
        !Array.isArray(field.enumNames) ||
        field.enumNames.length !== field.enum.length ||
        field.enumNames.some((label) => typeof label !== "string")
      )
        throw fail();
      fields.push({
        name,
        title: field.title ?? name,
        choices: field.enum.map((value, index) => ({
          value,
          label: (field.enumNames as string[])[index]!,
        })),
      });
    }
    if (
      !fields.length ||
      schema.required.some(
        (name) => !fields.some((field) => field.name === name),
      )
    )
      throw fail();
    forms.push({ id, message: params.message, fields });
  }
  if (!forms.length || forms.length > 10) throw fail();
  return { requestState: result.requestState, forms };
}

export class CalendarMcpError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    // A refusal from the server's tool itself (not sign-in or network).
    readonly fromTool = false,
    readonly notExecuted = false,
  ) {
    super(message);
    this.name = "CalendarMcpError";
  }
}

interface JsonRpcMessage {
  id?: number | string;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

function refusal(
  name: string,
  status: number | undefined,
  error: unknown,
  fromTool = false,
): CalendarMcpError {
  // Inspect errors only to select a fixed explanation. Never echo their text:
  // providers can include credentials, request arguments or personal data.
  const info = (error ?? {}) as {
    code?: number;
    status?: string;
    message?: string;
    details?: Array<{ reason?: string }>;
  };
  const message = typeof info.message === "string" ? info.message : "";
  const reason = Array.isArray(info.details)
    ? info.details.map((detail) => detail?.reason).join(" ")
    : "";
  if (info.code === -32020)
    return new CalendarMcpError(
      "Google rejected NUSHelper's request headers before executing the calendar action. This is a bot integration error.",
      status,
      fromTool,
    );
  if (info.code === -32022)
    return new CalendarMcpError(
      "Google rejected NUSHelper's protocol version before executing the calendar action. This is a bot integration error.",
      status,
      fromTool,
    );
  if (
    info.code === -32021 ||
    /MissingRequiredClientCapability/.test(reason) ||
    /requires user confirmation|form elicitation/i.test(message)
  ) {
    return new CalendarMcpError(
      "Google requires an additional approval for this calendar action, which NUSHelper cannot display yet. The action was not executed.",
      status,
      fromTool,
    );
  }
  if (/UserDeniedAction/.test(reason) || /user declined/i.test(message))
    return new CalendarMcpError(
      "The Google Calendar action was cancelled because approval was declined.",
      status,
      fromTool,
      // Only structured denial or Google's exact documented fallback is
      // strong enough to release a durable create-attempt guard.
      (Array.isArray(info.details) &&
        info.details.some((detail) => detail?.reason === "UserDeniedAction")) ||
        message.trim() ===
          "Action canceled. The user declined the confirmation request.",
    );
  if (/AdminPolicyBlock/.test(reason) || /administrator.*block/i.test(message))
    return new CalendarMcpError(
      "A Google administrator policy blocked this calendar action.",
      status,
      fromTool,
    );
  if (status === 401 || info.status === "UNAUTHENTICATED")
    return new CalendarMcpError(
      "Google refused the assistant's sign-in. Connect Google again in Settings.",
      401,
      fromTool,
    );
  if (status === 403 || info.status === "PERMISSION_DENIED")
    return new CalendarMcpError(
      "Google denied permission for this calendar action. Check the connected account's calendar access.",
      403,
      fromTool,
    );
  if (
    status === 404 ||
    info.status === "NOT_FOUND" ||
    /\bnot[ _]?found\b|\bdoes not exist\b/i.test(message)
  )
    return new CalendarMcpError(
      "Google Calendar couldn't do that: Not found.",
      404,
      fromTool,
    );
  return new CalendarMcpError(
    status === 429 || (status !== undefined && status >= 500)
      ? "Google Calendar is temporarily unavailable. Please try again later."
      : `Google Calendar rejected ${name}${status ? ` (HTTP ${status})` : ""}. The action could not be confirmed.`,
    status,
    fromTool,
  );
}

// The JSON-RPC reply with this id, from a JSON body or an SSE stream.
function readReply(
  body: string,
  contentType: string,
  id: number,
): JsonRpcMessage | null {
  const messages: unknown[] = [];
  if (contentType.includes("text/event-stream")) {
    for (const block of body.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (!data) continue;
      try {
        messages.push(JSON.parse(data));
      } catch {
        // Not a JSON-RPC message.
      }
    }
  } else if (body.trim()) {
    try {
      const parsed = JSON.parse(body);
      messages.push(...(Array.isArray(parsed) ? parsed : [parsed]));
    } catch {
      return null;
    }
  }
  return (
    (messages.find(
      (message) => (message as JsonRpcMessage)?.id === id,
    ) as JsonRpcMessage) ?? null
  );
}

export async function callCalendarTool(
  name: string,
  args: Record<string, unknown>,
  accessToken: string,
  fetchImpl: Fetch = fetch,
  options: CalendarToolOptions = {},
): Promise<ToolResult> {
  // One request only, including for writes: never replay a failed/uncertain POST.
  let response: Response;
  let body: string;
  try {
    response = await fetchImpl(CALENDAR_MCP_URL, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        // Required HTTP routing metadata in MCP 2026-07-28 (SEP-2243).
        // Google rejects missing/mismatched values with -32020 before auth.
        "MCP-Method": "tools/call",
        "MCP-Name": name,
        "Accept-Language": "en-SG, en;q=0.9",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          ...options.continuation,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientInfo": {
              name: "nushelper",
              version: "1",
            },
            // Only clients that can durably save and render the challenge
            // advertise support. A local Create button is not this approval.
            "io.modelcontextprotocol/clientCapabilities": options.onApproval
              ? { elicitation: { form: {} } }
              : {},
          },
        },
      }),
      signal: AbortSignal.timeout(20_000),
    });
    body = await response.text();
  } catch {
    throw new CalendarMcpError(
      "Couldn't reach Google Calendar. The action's outcome could not be confirmed.",
    );
  }
  const reply = readReply(body, response.headers.get("content-type") ?? "", 2);
  if (!response.ok || reply?.error) {
    let error: unknown = reply?.error;
    if (!error) {
      try {
        error = (JSON.parse(body) as { error?: unknown })?.error;
      } catch {
        // HTTP errors need not contain JSON. The body is never exposed.
      }
    }
    throw refusal(name, response.ok ? undefined : response.status, error);
  }
  if (!reply || !reply.result || typeof reply.result !== "object")
    throw new CalendarMcpError("Google Calendar sent no usable reply.");
  const result = reply.result as ToolResult;
  if (result.resultType === "input_required") {
    if (options.onApproval)
      return options.onApproval(calendarChallenge(result));
    throw refusal(name, undefined, { code: -32021 });
  }
  if (result.isError) {
    throw refusal(
      name,
      undefined,
      result._meta?.["google.com/error"] ?? {
        message: result.content?.find((part) => part.text)?.text ?? "",
      },
      true,
    );
  }
  return result;
}
