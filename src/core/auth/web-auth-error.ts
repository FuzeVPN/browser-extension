// SPDX-License-Identifier: MPL-2.0

export class WebAuthError extends Error {
  constructor(
    readonly code:
      | "web_login_unavailable"
      | "web_login_busy"
      | "web_login_timeout"
      | "web_login_invalid_callback"
      | "web_login_denied"
      | "web_login_cancelled",
  ) {
    super(code);
    this.name = "WebAuthError";
  }
}
