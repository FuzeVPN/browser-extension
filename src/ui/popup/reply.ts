// SPDX-License-Identifier: MPL-2.0

import { API_TIMEOUT_MS } from "../../core/shared/config";
import type { ExtensionRequest } from "../../core/shared/messages";

export class PopupReplyTimeout extends Error {}

function replyDeadline(type: ExtensionRequest["type"]): number {
  switch (type) {
    case "get_snapshot":
    case "refresh_network":
    case "set_language_preference":
    case "cancel_web_login":
      return 10_000;
    case "web_login":
      // Interactive authorization lasts up to five minutes before finalization.
      return 6 * 60_000;
    case "refresh_ad_blocking":
    case "refresh_devices":
    case "refresh_locations":
    case "resend_verification":
      return 2 * API_TIMEOUT_MS;
    default:
      // Account refresh and changes of protection can involve several API calls.
      return 3 * API_TIMEOUT_MS;
  }
}

/** Only bound the popup's wait. The worker may still finish the command and publish it. */
export async function awaitPopupReply(
  type: ExtensionRequest["type"],
  reply: Promise<unknown>,
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reply,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new PopupReplyTimeout()), replyDeadline(type));
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
