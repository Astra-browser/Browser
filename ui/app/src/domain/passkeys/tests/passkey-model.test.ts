import { describe, expect, it } from "vitest";
import {
  passkeyErrorMessage,
  passkeyPromptMessage,
  passkeyStateLabel,
  passkeyUnavailableMessage,
} from "../passkey-model";

describe("passkey copy", () => {
  it("maps every Settings error code to a non-empty sentence", () => {
    for (const code of [
      "auth",
      "pin_policy",
      "locked",
      "rate_limited",
      "unavailable",
      "not_initialized",
      "unsupported",
      "vault_unreadable",
    ]) {
      expect(passkeyErrorMessage(code).length).toBeGreaterThan(0);
    }
    expect(passkeyErrorMessage(null)).toBe("");
  });

  it("names the state the person is in", () => {
    expect(passkeyStateLabel(false, true, true)).toBe("Passkeys are off");
    expect(passkeyStateLabel(true, false, false)).toBe("Passkeys are off");
    expect(passkeyStateLabel(true, true, false)).toBe("Locked");
    expect(passkeyStateLabel(true, true, true)).toBe("Unlocked");
  });

  it("keeps private-window and PIN prompts distinct", () => {
    expect(passkeyPromptMessage({ type: "private-blocked" })).toMatch(/private/i);
    expect(passkeyPromptMessage({ type: "pin-required" })).toMatch(/PIN to continue/i);
    expect(passkeyPromptMessage({ type: "pin-invalid", retries: 3 })).toMatch(/incorrect/i);
  });

  it("names Windows Hello instead of a generic unsupported build", () => {
    const ready = passkeyUnavailableMessage({
      error: "windows_hello",
      system_auth_available: true,
    });
    expect(ready).toMatch(/Windows Hello/);
    expect(ready).toMatch(/does not keep its own passkey vault/i);

    const notSetUp = passkeyUnavailableMessage({
      error: "windows_hello",
      system_auth_available: false,
    });
    expect(notSetUp).toMatch(/Windows Hello/);
    expect(notSetUp).toMatch(/isn't set up/i);
    expect(notSetUp).toMatch(/Windows Settings/i);

    expect(
      passkeyUnavailableMessage({
        error: "platform_unsupported",
        system_auth_available: false,
      }),
    ).toMatch(/this build/i);
    expect(passkeyUnavailableMessage(null)).toBe("");
  });
});
