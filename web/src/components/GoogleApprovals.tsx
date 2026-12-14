import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import { useConfirm } from "./dialog";
import { Button, Notice, Row, Select } from "./ui";

interface Approval {
  id: string;
  revision: string;
  name: string;
  status: "pending" | "processing" | "failed";
  expiresAt: number;
  details: string[];
  forms: Array<{
    id: string;
    message: string;
    fields: Array<{
      name: string;
      title: string;
      choices: Array<{ value: string; label: string }>;
    }>;
  }>;
}

const ACTIONS: Record<string, string> = {
  list_events: "Read calendar events",
  get_event: "Read an event",
  create_event: "Create an event",
  update_event: "Update an event",
  delete_event: "Delete an event",
};

function ApprovalRequest({
  approval,
  fresh,
  onDone,
}: {
  approval: Approval;
  fresh: boolean;
  onDone: (message: string) => void;
}) {
  const confirm = useConfirm();
  const [selected, setSelected] = useState<
    Record<string, Record<string, string>>
  >({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const expired = approval.expiresAt <= Date.now();
  const ready = approval.forms.every((form) =>
    form.fields.every((field) =>
      field.choices.some(
        (choice) => choice.value === selected[form.id]?.[field.name],
      ),
    ),
  );
  const read = [
    "list_events",
    "get_event",
    "list_calendars",
    "get_calendar",
  ].includes(approval.name);

  const submit = async () => {
    if (!ready || !fresh || busy || expired) return;
    const labels = approval.forms.flatMap((form) =>
      form.fields.map(
        (field) =>
          field.choices.find(
            (choice) => choice.value === selected[form.id]?.[field.name],
          )!.label,
      ),
    );
    const permitted = Object.values(selected).every((fields) =>
      Object.values(fields).every((value) => value !== "DENY_ONCE"),
    );
    if (
      permitted &&
      !(await confirm({
        title: "Apply Google approval?",
        body: `${labels.join("; ")}. ${read ? "This finishes the calendar read. Return to your event afterward." : "This runs the calendar action shown below now."} Google remembers persistent choices when offered; they can grant access to future matching requests.`,
        confirmLabel: read ? "Approve calendar read" : "Approve and run action",
        danger: approval.name === "delete_event",
      }))
    )
      return;
    setBusy(true);
    setError("");
    try {
      const result = await api<{ message: string }>("google/approvals", {
        method: "POST",
        body: {
          id: approval.id,
          revision: approval.revision,
          selections: selected,
        },
      });
      setSelected({});
      onDone(result.message);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not confirm the action. Refresh its status before trying again.",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      className="mt-4 border-t border-line pt-4"
      aria-label={ACTIONS[approval.name] ?? "Calendar action"}
    >
      <h3 className="text-sm font-semibold">
        {ACTIONS[approval.name] ?? "Calendar action"}
      </h3>
      <ul className="mt-2 space-y-1 text-sm text-muted">
        {approval.details.map((detail, index) => (
          <li key={index} className="break-words">
            {detail}
          </li>
        ))}
      </ul>
      {approval.status !== "pending" ? (
        <Notice tone="info">
          {approval.status === "processing"
            ? "This action is being handled or its result is uncertain. Refresh its status and check Google Calendar before sending another request."
            : "This action could not be confirmed. Check Google Calendar before sending another request. It will not be retried automatically."}
        </Notice>
      ) : expired ? (
        <Notice tone="info">
          This approval expired. Send the event again for a fresh preview.
        </Notice>
      ) : (
        <>
          {approval.forms.map((form, formIndex) => (
            <div key={form.id} className="mt-3 space-y-3">
              <p className="whitespace-pre-wrap break-words text-sm">
                {form.message}
              </p>
              {form.fields.map((field, fieldIndex) => (
                <label
                  key={field.name}
                  className="block text-sm"
                  htmlFor={`google-${approval.id}-${formIndex}-${fieldIndex}`}
                >
                  <span className="mb-1 block font-medium">{field.title}</span>
                  <Select
                    id={`google-${approval.id}-${formIndex}-${fieldIndex}`}
                    disabled={busy || !fresh}
                    value={selected[form.id]?.[field.name] ?? ""}
                    onChange={(event) => {
                      const value = event.target.value;
                      setSelected((current) => ({
                        ...current,
                        [form.id]: { ...current[form.id], [field.name]: value },
                      }));
                    }}
                  >
                    <option value="" disabled>
                      Choose an option…
                    </option>
                    {field.choices.map((choice) => (
                      <option key={choice.value} value={choice.value}>
                        {choice.label}
                      </option>
                    ))}
                  </Select>
                </label>
              ))}
            </div>
          ))}
          <p className="mt-3 text-xs text-muted">
            {read
              ? "Approval finishes this read only. Then return to Telegram and press Create again, or resend an expired preview."
              : "Approval runs this pending calendar action now."}
          </p>
          <Button
            className="mt-3"
            variant="secondary"
            disabled={!ready || !fresh || busy}
            onClick={() => void submit()}
          >
            {busy ? "Applying…" : "Apply selected choice"}
          </Button>
        </>
      )}
      {error && <Notice tone="error">{error}</Notice>}
    </section>
  );
}

export function GoogleApprovals({
  fresh,
  refresh,
}: {
  fresh: boolean;
  refresh: number;
}) {
  const [approvals, setApprovals] = useState<Approval[] | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    setBusy(true);
    try {
      const result = await api<{ approvals: Approval[] }>("google/approvals");
      setApprovals(result.approvals);
      setError("");
    } catch {
      setError("Could not load Google approvals. Try refreshing.");
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load, refresh]);
  return (
    <Row
      label="Google approvals"
      help="Review Google's requests here. Choose Always allow when offered to avoid repeated Google prompts for matching actions. Google may require separate permission for reading and creating events."
    >
      <div aria-busy={busy}>
        <Button variant="secondary" disabled={busy} onClick={() => void load()}>
          {busy ? "Checking…" : "Refresh approvals"}
        </Button>
        {message && <Notice tone="info">{message}</Notice>}
        {error && <Notice tone="error">{error}</Notice>}
        {approvals?.length === 0 && (
          <p className="mt-3 text-sm text-muted">
            No pending Google approvals. Use Check above to test calendar reads.
            If event creation needs permission, confirm an event in Telegram or
            Chat, then refresh this list.
          </p>
        )}
        {!fresh && (
          <Notice tone="info">
            Sign in again using Keys above before granting calendar permissions.
          </Notice>
        )}
        {approvals?.map((approval) => (
          <ApprovalRequest
            key={`${approval.id}:${approval.revision}`}
            approval={approval}
            fresh={fresh}
            onDone={(text) => {
              setMessage(text);
              void load();
            }}
          />
        ))}
      </div>
    </Row>
  );
}
