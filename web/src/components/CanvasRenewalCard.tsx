import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import { useConfirm } from "./dialog";
import { errorText, LoadError, Skeleton } from "./page";
import { Button, Card, Notice, Row, formatDate } from "./ui";

interface Status {
  status: string;
  message: string;
  expiresAt?: string;
  renewedAt?: string;
  purpose?: string;
}

export function CanvasRenewalCard({ fresh }: { fresh: boolean }) {
  const confirm = useConfirm();
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    setError(null);
    api<Status>("canvas/renewal")
      .then(setStatus)
      .catch((e) => setError(errorText(e)));
  }, []);
  useEffect(load, [load]);
  const run = async (action: "check" | "enable" | "disable") => {
    if (
      !(await confirm({
        title:
          action === "disable"
            ? "Turn off automatic renewal?"
            : action === "enable"
              ? "Enable automatic renewal?"
              : "Check Canvas renewal?",
        body:
          action === "disable"
            ? "Stops future checks. Existing Canvas tokens stay valid; an in-flight request may finish."
            : "This may create a new 30-day Canvas token. It is checked and saved encrypted before use. Existing tokens are never revoked.",
        confirmLabel:
          action === "disable"
            ? "Turn off"
            : action === "enable"
              ? "Enable renewal"
              : "Check renewal",
      }))
    )
      return;
    setBusy(true);
    setError(null);
    try {
      setStatus(
        await api<Status>("canvas/renewal", {
          method: "POST",
          body: { action },
        }),
      );
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const needsAttention =
    status && ["error", "blocked", "uncertain"].includes(status.status);
  return (
    <Card
      title="Canvas renewal"
      description="Checked daily at 7:30am Singapore time. New tokens last 30 days and are replaced seven days before expiry."
    >
      <Row
        label="Automatic renewal"
        help="Replacement tokens are validated and stored encrypted. Your previous tokens stay untouched."
      >
        <Button
          variant="secondary"
          disabled={!fresh || busy || !status}
          onClick={() =>
            void run(status?.status === "off" ? "enable" : "disable")
          }
        >
          {status?.status === "off" ? "Enable" : "Turn off"}
        </Button>
      </Row>
      <div className="space-y-3 px-5 py-4">
        {!status && !error && <Skeleton className="h-4 w-3/4" />}
        {status && (
          <Notice tone={needsAttention ? "error" : "info"}>
            {status.message}
          </Notice>
        )}
        {status?.expiresAt && (
          <p className="text-sm text-muted">
            Expires:{" "}
            <strong className="font-semibold text-ink">
              {formatDate(status.expiresAt)}
            </strong>
          </p>
        )}
        {status?.renewedAt && (
          <p className="text-sm text-muted">
            Last renewed: {formatDate(status.renewedAt)}
          </p>
        )}
        {needsAttention && status?.purpose && (
          <p className="break-words text-sm text-muted">
            In Canvas Account → Settings, review the token named “
            {status.purpose}”. No duplicate creation is attempted after an
            uncertain result. Supply a fresh Canvas key to start a new renewal
            operation.
          </p>
        )}
        {error && <LoadError message={error} onRetry={load} />}
        <Button
          variant="secondary"
          disabled={
            !fresh ||
            busy ||
            !status ||
            status.status === "off" ||
            status.status === "uncertain" ||
            status.status === "blocked"
          }
          onClick={() => void run("check")}
        >
          {busy ? "Checking…" : "Check renewal now"}
        </Button>
        {!fresh && (
          <p className="text-sm text-muted">
            Sign in again to change renewal settings or run a check.
          </p>
        )}
      </div>
    </Card>
  );
}
