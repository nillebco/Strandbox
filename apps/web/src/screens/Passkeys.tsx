import type { IdentityFile } from "@strandbox/crypto";
import { useState } from "react";
import { Button, useToast } from "../feedback.js";
import { PrfUnavailableError, passkeyCredentialIds } from "../identity.js";
import { IconKey, IconShield } from "../ui.js";

/** A short, stable label for a credential id (base64): enough to tell passkeys apart, not a secret. */
export const shortCredentialId = (id: string): string => (id.length > 12 ? `${id.slice(0, 12)}…` : id);

const PRF_MISSING =
  "This browser or passkey provider does not support the WebAuthn PRF extension, so a passkey cannot unlock your identity here.";

function useGuard() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const guard = async (what: string, fn: () => Promise<void>) => {
    setBusy(what);
    setError(null);
    try {
      await fn();
    } catch (e) {
      if (e instanceof PrfUnavailableError) setError(PRF_MISSING);
      else
        setError(e instanceof DOMException && e.name === "NotAllowedError" ? "The passkey request was cancelled." : (e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  return { busy, error, guard };
}

interface OfferProps {
  credentialId: string;
  canCreate: boolean;
  onReRegister: () => Promise<void>;
  onAdd: () => Promise<void>;
  onDismiss: () => void;
}

/** After a recovery unlock that followed a passkey which opened nothing on this device. */
export function PasskeyOffer({ credentialId, canCreate, onReRegister, onAdd, onDismiss }: OfferProps) {
  const { busy, error, guard } = useGuard();
  return (
    <section className="card attention" data-testid="passkey-offer">
      <h2 className="section-title">
        <IconKey />
        Make your passkey work on this device
      </h2>
      <p>
        Your passkey <code>{shortCredentialId(credentialId)}</code> answered but did not unlock your identity here: its provider gives this
        device another secret for the same passkey.
      </p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="row wrap">
        <Button disabled={busy !== null} pending={busy === "re"} pendingLabel="Re-registering…" onClick={() => guard("re", onReRegister)}>
          Re-register this passkey for this device
        </Button>
        <Button
          className="secondary"
          disabled={busy !== null || !canCreate}
          pending={busy === "add"}
          pendingLabel="Adding…"
          onClick={() => guard("add", onAdd)}
        >
          Add a passkey
        </Button>
        <button type="button" className="link" disabled={busy !== null} onClick={onDismiss}>
          Not now
        </button>
      </div>
      <p className="muted small">
        Re-registering replaces this passkey's entry in your identity file. Devices that already hold your identity keep their own entry,
        but a device that restores it later gets the entry written last. Adding a new passkey avoids that.
      </p>
    </section>
  );
}

interface Props {
  file: IdentityFile;
  canCreate: boolean;
  backupError: string | null;
  onAdd: () => Promise<void>;
  onRemove: (credentialId: string) => Promise<void>;
}

/** The passkeys that unlock this identity; the recovery phrase always does too. */
export function Passkeys({ file, canCreate, backupError, onAdd, onRemove }: Props) {
  const { busy, error, guard } = useGuard();
  const [confirm, setConfirm] = useState<string | null>(null);
  const notify = useToast();
  const ids = passkeyCredentialIds(file);
  return (
    <section className="card passkeys" data-testid="passkeys">
      <h3 className="section-title">
        <IconShield />
        Passkeys
      </h3>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {backupError && (
        <p className="warn" role="alert">
          {backupError}
        </p>
      )}
      {ids.length === 0 ? (
        <p className="muted">No passkey: this identity is unlocked with the recovery phrase only.</p>
      ) : (
        <ul className="lists">
          {ids.map((id) => (
            <li key={id} className="row spread">
              <code title={id}>
                <IconKey size={16} />
                {shortCredentialId(id)}
              </code>
              {confirm === id ? (
                <span>
                  <Button
                    className="danger"
                    disabled={busy !== null}
                    pending={busy === id}
                    pendingLabel="Removing…"
                    onClick={() =>
                      guard(id, async () => {
                        await onRemove(id);
                        notify("Passkey removed.");
                      })
                    }
                  >
                    Confirm removal
                  </Button>{" "}
                  <button type="button" className="link" onClick={() => setConfirm(null)}>
                    Cancel
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  className="link"
                  aria-label={`Remove passkey ${shortCredentialId(id)}`}
                  disabled={busy !== null}
                  onClick={() => setConfirm(id)}
                >
                  Remove
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      <Button
        className="secondary"
        disabled={busy !== null || !canCreate}
        pending={busy === "add"}
        pendingLabel="Adding…"
        onClick={() =>
          guard("add", async () => {
            await onAdd();
            notify("Passkey added.");
          })
        }
      >
        Add a passkey on this device
      </Button>
      <p className="hint">The 24-word recovery phrase always unlocks your identity, whatever passkeys you remove.</p>
    </section>
  );
}
