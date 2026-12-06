import type { PasskeyPrompt, PasskeyStatusView } from "$shared/ipc/bindings";
import * as m from "$shared/i18n/messages";

/** Closed copy for a vault operation's error code. */
export function passkeyErrorMessage(code: string | null | undefined): string {
  switch (code) {
    case "auth":
      return m.passkey_error_auth();
    case "pin_policy":
      return m.passkey_error_pin_policy();
    case "locked":
      return m.passkey_error_locked();
    case "rate_limited":
      return m.passkey_error_locked();
    case "unavailable":
    case "not_initialized":
    case "unsupported":
      return m.passkey_error_unavailable();
    case "vault_unreadable":
      return m.passkey_error_vault_unreadable();
    default:
      return "";
  }
}

/** Closed copy for a prompt the engine raised. */
export function passkeyPromptMessage(prompt: PasskeyPrompt): string {
  switch (prompt.type) {
    case "private-blocked":
      return m.passkey_prompt_private();
    case "pin-invalid":
    case "uv-invalid":
      return m.passkey_prompt_pin_invalid();
    case "pin-auth-blocked":
    case "device-blocked":
    case "uv-blocked":
      return m.passkey_prompt_pin_blocked();
    case "already-registered":
      return m.passkey_prompt_already();
    case "pin-not-set":
    case "select-device":
      return m.passkey_prompt_blocked();
    default:
      return m.passkey_prompt_pin();
  }
}

/** The Settings row's state line. */
export function passkeyStateLabel(enabled: boolean, exists: boolean, unlocked: boolean): string {
  if (!enabled) return m.passkey_state_off();
  if (!exists) return m.passkey_state_off();
  return unlocked ? m.passkey_unlocked() : m.passkey_locked();
}

/**
 * The one line a build without Astra's vault shows. Windows is not a generic
 * "unsupported" case: the platform authenticator is Windows Hello, and the
 * line must name it.
 */
export function passkeyUnavailableMessage(
  status: Pick<PasskeyStatusView, "error" | "system_auth_available"> | null,
): string {
  if (status?.error === "windows_hello") {
    return status.system_auth_available
      ? m.passkey_windows_hello()
      : m.passkey_windows_hello_unavailable();
  }
  if (status?.error === "platform_unsupported") return m.passkey_unavailable_build();
  return "";
}
