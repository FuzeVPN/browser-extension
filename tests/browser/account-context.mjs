// SPDX-License-Identifier: MPL-2.0

const accountCommands = new Set([
  "set_location_favorite",
  "set_ad_blocking",
  "set_ad_blocking_level",
  "logout",
  "resend_verification",
  "delete_device",
  "reset_device_identity",
  "select_location",
  "select_automatic_location",
  "change_location",
  "connect",
]);

// Direct worker calls in native tests stand in for a freshly opened popup.
// Preserve any explicit context, including a deliberately stale one.
export async function withAccountContext(message, send) {
  if (!accountCommands.has(message.type) || Object.hasOwn(message, "accountContext"))
    return message;
  const reply = await send({ type: "get_snapshot" });
  const accountContext = reply?.snapshot?.accountContext;
  if (!reply?.ok || typeof accountContext !== "string" || !accountContext)
    throw new Error(`Missing account context before ${message.type}`);
  return { ...message, accountContext };
}

export async function sendChromiumCommand(page, message) {
  const send = (request) => page.evaluate((value) => chrome.runtime.sendMessage(value), request);
  return send(await withAccountContext(message, send));
}
