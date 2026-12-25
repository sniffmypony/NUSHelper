import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { ReplacementStatus } from "../../../src/soclaas/replacement";
import { useConfirm } from "./dialog";
import { errorText, LoadError, Skeleton } from "./page";
import { Button, Card, Input, Notice, Row, formatDate } from "./ui";

const route = "ai/key-replacement";
const expirySource = (source?: string) =>
  source === "provider"
    ? "reported by SoCLaaS"
    : source === "owner-confirmed"
      ? "confirmed by you"
      : "source unknown";
const waiting = new Set([
  "starting",
  "pending",
  "claiming",
  "validating",
  "cleaning",
]);

function ExpiryForm({
  disabled,
  onSave,
}: {
  disabled: boolean;
  onSave(date: string, keyId?: string): Promise<void>;
}) {
  const [date, setDate] = useState("");
  const [keyId, setKeyId] = useState("");
  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (date) void onSave(`${date}Z`, keyId.trim() || undefined);
      }}
    >
      <label className="block space-y-1 text-sm">
        <span>Actual expiry in UTC</span>
        <Input
          type="datetime-local"
          step="1"
          required
          value={date}
          disabled={disabled}
          onChange={(event) => setDate(event.target.value)}
        />
      </label>
      <label className="block space-y-1 text-sm">
        <span>Portal key ID (optional)</span>
        <Input
          inputMode="numeric"
          pattern="[0-9]{1,20}"
          maxLength={20}
          value={keyId}
          disabled={disabled}
          onChange={(event) => setKeyId(event.target.value)}
        />
      </label>
      <Button type="submit" variant="secondary" disabled={disabled || !date}>
        Confirm actual expiry
      </Button>
    </form>
  );
}

export function SoclaasReplacementCard({
  fresh,
  onSaved,
}: {
  fresh: boolean;
  onSaved(): void;
}) {
  const confirm = useConfirm();
  const [status, setStatus] = useState<ReplacementStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const load = useCallback(() => {
    setError(null);
    api<ReplacementStatus>(route)
      .then(setStatus)
      .catch((e) => setError(errorText(e)));
  }, []);
  useEffect(load, [load, fresh]);
  const run = useCallback(
    async (
      action: string,
      extra: Record<string, unknown> = {},
      automatic = false,
    ) => {
      if (inFlight.current) return;
      inFlight.current = true;
      if (!automatic) {
        setBusy(true);
        setError(null);
      }
      try {
        setStatus(
          await api<ReplacementStatus>(route, {
            method: "POST",
            body: { action, ...extra },
          }),
        );
        if (["activate", "rollback"].includes(action)) onSaved();
      } catch (e) {
        setError(errorText(e));
      } finally {
        inFlight.current = false;
        if (!automatic) setBusy(false);
      }
    },
    [onSaved],
  );
  useEffect(() => {
    if (!fresh || !status || !waiting.has(status.phase) || error) return;
    const timer = window.setInterval(() => void run("check", {}, true), 5000);
    return () => window.clearInterval(timer);
  }, [fresh, status, error, run]);

  const approve = async (
    action: "start" | "activate" | "cleanup" | "rollback" | "resolve",
  ) => {
    const prompts = {
      start: {
        title: "Prepare an additional SoCLaaS key?",
        body: "Opens one browser approval request. Choose your project, the suggested name and actual expiry there, then enter the email code in SoCLaaS. Your active key stays in use until you separately activate the candidate.",
        confirmLabel: "Start browser approval",
      },
      activate: {
        title: "Activate the validated candidate?",
        body: `Replaces the active key ending ${status?.active.lastFour ?? "unknown"} with the candidate ending ${status?.candidate?.lastFour ?? "unknown"} in encrypted Settings. Other runtimes normally refresh within about 30 seconds. Keep the previous provider key valid for overlap and rollback.`,
        confirmLabel: "Activate candidate",
      },
      cleanup: {
        title: "Revoke only the staged candidate?",
        body: "Revokes the staged key shown here and removes its encrypted copy after verification. The original and active keys are preserved.",
        confirmLabel: "Revoke candidate",
        danger: true,
      },
      rollback: {
        title: "Restore the previous key?",
        body: "Validates the previous encrypted credential before restoring it. Neither provider key will be revoked.",
        confirmLabel: "Restore previous key",
      },
      resolve: {
        title: "Have you reviewed this operation in SoCLaaS?",
        body: "Confirm you inspected the suggested key name and dealt with any outstanding approval and orphaned candidate in the portal. The guard waits for the reported pairing deadline, or a one-hour review cooldown when that deadline is unknown. The cooldown does not prove expiry. An available candidate must already be invalid. No issuance or revocation is retried.",
        confirmLabel: "I reviewed the portal",
      },
    };
    if (await confirm(prompts[action]))
      await run(action, { operationId: status?.operationId });
  };
  if (status && !status.configured) return null;
  const disabled = !fresh || busy;
  const candidate = status?.candidate;
  const staged = status && ["staged", "ready"].includes(status.phase);
  const canStart =
    status &&
    ["idle", "activated", "rolled-back", "discarded"].includes(status.phase);
  const stale =
    status?.active.lastCheckedAt &&
    Date.now() - Date.parse(status.active.lastCheckedAt) > 5 * 60_000;
  return (
    <Card
      title="SoCLaaS key replacement"
      description="Browser approval, encrypted staging and a separate activation. Expiry reminders go to Telegram at seven, three and one day, then at expiry."
    >
      <div className="space-y-3 px-5 py-4">
        {!status && !error && <Skeleton className="h-4 w-3/4" />}
        {!status && error && <LoadError message={error} onRetry={load} />}
        {status && (
          <Notice
            tone={
              ["uncertain", "expired"].includes(status.phase) ? "error" : "info"
            }
          >
            {status.message}
          </Notice>
        )}
        {!fresh && (
          <Notice tone="info">
            Sign in again above to approve replacements, see pairing details or
            confirm expiry.
          </Notice>
        )}
        {status && error && <Notice tone="error">{error}</Notice>}
        {status?.name && (
          <p className="break-words text-sm text-muted">
            Suggested portal key name: {status.name}
          </p>
        )}
        {status?.approval && fresh && (
          <div className="space-y-2 text-sm">
            <p>
              Pairing code:{" "}
              <strong className="font-mono">{status.approval.code}</strong>
            </p>
            <p>
              <a
                className="text-accent-text underline underline-offset-2"
                href={status.approval.url}
                target="_blank"
                rel="noreferrer"
              >
                Open SoCLaaS approval
              </a>
            </p>
            <p className="text-muted">
              Approval deadline: {formatDate(status.approval.expiresAt)}. Select
              an additional key; preserve your existing key.
            </p>
          </div>
        )}
        {canStart && (
          <Button
            disabled={disabled || !status?.pairingEnabled}
            onClick={() => void approve("start")}
          >
            Prepare replacement
          </Button>
        )}
        {status && (
          <div className="space-y-2 text-sm text-muted">
            <p className="font-medium text-ink">How to replace your key</p>
            <ol className="list-decimal space-y-2 pl-5">
              <li>
                Choose <strong>Prepare replacement</strong>, then confirm{" "}
                <strong>Start browser approval</strong>. Sign in again first if
                prompted.
              </li>
              <li>
                Keep this Settings page open. Choose{" "}
                <strong>Open SoCLaaS approval</strong> and enter the pairing
                code shown here.
              </li>
              <li>
                In SoCLaaS, choose your project, use the suggested key name and
                select an expiry for the additional key. Keep your existing key
                valid.
              </li>
              <li>
                Request the email verification code, enter it in SoCLaaS and
                complete approval before the deadline shown here.
              </li>
              <li>
                Return here. NUSHelper receives, encrypts and checks the new key
                automatically. In the candidate section, confirm its actual
                expiry in UTC and its portal key ID if known.
              </li>
              <li>
                Once the checks pass, choose <strong>Activate candidate</strong>{" "}
                and confirm the switch. Your previous key stays valid unless you
                revoke it in SoCLaaS.
              </li>
            </ol>
          </div>
        )}
        {status && !status.pairingEnabled && (
          <p className="text-sm text-muted">
            Browser pairing is unavailable on this deployment. The portal can
            still be used to obtain a key for the encrypted Keys field above.
          </p>
        )}
        {status && waiting.has(status.phase) && (
          <Button
            variant="secondary"
            disabled={disabled}
            onClick={() => void run("check")}
          >
            Check approval
          </Button>
        )}
        {status?.phase === "activated" && (
          <Button
            variant="secondary"
            disabled={disabled}
            onClick={() => void run("check")}
          >
            Verify active key
          </Button>
        )}
        {status && ["uncertain", "expired"].includes(status.phase) && (
          <Button
            variant="secondary"
            disabled={disabled}
            onClick={() => void approve("resolve")}
          >
            Resolve after portal review
          </Button>
        )}
        {status && (
          <p className="text-sm">
            <a
              className="text-accent-text underline underline-offset-2"
              href="https://soclaas-portal.comp.nus.edu.sg/projects#api-keys"
              target="_blank"
              rel="noreferrer"
            >
              Review project keys in SoCLaaS
            </a>
          </p>
        )}
      </div>
      {candidate && (
        <Row
          label={`Candidate ending ${candidate.lastFour}`}
          help="Stored encrypted separately from your active key. Model discovery verifies access without an AI completion."
        >
          <div className="space-y-3">
            {candidate.validatedAt && (
              <p className="text-sm text-muted">
                Checked {formatDate(candidate.validatedAt)} ·{" "}
                {candidate.modelCount} models.{" "}
                {candidate.missingModels.length
                  ? `Missing configured models: ${candidate.missingModels.join(", ")}`
                  : "Configured models found."}
              </p>
            )}
            {candidate.expiresAt && (
              <p className="text-sm">
                Expires {formatDate(candidate.expiresAt)} ({candidate.expiresAt}
                , {expirySource(candidate.expirySource)}).
              </p>
            )}
            {staged && (
              <>
                <ExpiryForm
                  disabled={disabled}
                  onSave={(date, keyId) =>
                    run("expiry", {
                      target: "candidate",
                      expiresAt: date,
                      keyId,
                    })
                  }
                />
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="secondary"
                    disabled={disabled}
                    onClick={() => void run("check")}
                  >
                    Check candidate
                  </Button>
                  <Button
                    disabled={disabled || status?.phase !== "ready"}
                    onClick={() => void approve("activate")}
                  >
                    Activate candidate
                  </Button>
                  <Button
                    variant="danger-quiet"
                    disabled={disabled}
                    onClick={() => void approve("cleanup")}
                  >
                    Revoke candidate
                  </Button>
                </div>
              </>
            )}
          </div>
        </Row>
      )}
      {status && (
        <Row
          label="Active key expiry"
          help="Confirm the exact date for the key currently in use. Unknown dates are never inferred from default lifetimes. UTC is eight hours behind Singapore."
        >
          <div className="space-y-3">
            <p className="text-sm">
              {status.active.expiresAt
                ? `${formatDate(status.active.expiresAt)} (${status.active.expiresAt}, ${expirySource(status.active.source)})`
                : "Unknown — confirm from the portal."}
              {status.active.keyId ? ` Key ID ${status.active.keyId}.` : ""}
            </p>
            {stale && (
              <Notice tone="error">
                Expiry monitoring is delayed. Last check:{" "}
                {formatDate(status.active.lastCheckedAt!)}. Review the reminder
                dispatcher.
              </Notice>
            )}
            <ExpiryForm
              disabled={disabled}
              onSave={(date, keyId) =>
                run("expiry", { target: "active", expiresAt: date, keyId })
              }
            />
            {status.canRollback && (
              <Button
                variant="secondary"
                disabled={disabled}
                onClick={() => void approve("rollback")}
              >
                Restore previous key
              </Button>
            )}
          </div>
        </Row>
      )}
    </Card>
  );
}
