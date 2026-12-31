// SPDX-License-Identifier: MPL-2.0

import type { Device } from "../../core/api/types";
import type { AppErrorCode, AppSnapshot } from "../../core/shared/state";
import { deviceDisplayName, deviceIsHeld, deviceKindMessageKey } from "./device-display";
import { deviceAccessibleName, deviceDisplayNames } from "./device-accessible-name";
import { abandonedCommand } from "./abandoned-command";
import { formatCount, setDisabled, setText } from "./dom";
import { elements } from "./elements";
import {
  snapshot,
  communicationFailed,
  accountEpoch,
  locale,
  dateFormat,
  message,
  errorMessage,
  isBusy,
  isolatedText,
  abandonedNotice,
  setAbandoned,
  request,
  renderSnapshot,
  type PopupResponse,
  type PendingRequest,
} from "./context";
import { replaceListChildren } from "./list-rows";

interface DeviceFailure {
  transport: boolean;
  code: AppErrorCode;
  retryAfter: number | null;
}

let devicesRefreshPending: PendingRequest = false;
let devicesAction = 0;
// What the last list refresh reported, or a command whose device left the list.
let devicesFailure: DeviceFailure | null = null;
// A refused deletion belongs to its device: it stays reported while that device is
// listed, whatever other device command starts, succeeds or is refused meanwhile.
const deviceRefusals = new Map<string, DeviceFailure>();
const deviceDeletions = new Set<string>();
let returnToSettingsAfterDevices = false;
let currentBrowserName = "Browser";
let renderedDevices = "";

export function bindDeviceEvents(): void {
  elements.manageDevicesButton.addEventListener("click", openDevices);
  elements.errorManageDevicesButton.addEventListener("click", openDevices);
  elements.closeDevicesButton.addEventListener("click", () => elements.devicesDialog.close());
  elements.devicesDialog.addEventListener("close", () => {
    const returnToSettings = returnToSettingsAfterDevices;
    returnToSettingsAfterDevices = false;
    if (returnToSettings && snapshot?.profile && !elements.settingsPanel.open) {
      elements.settingsPanel.showModal();
      elements.manageDevicesButton.focus();
    } else if (snapshot?.profile) {
      (elements.errorManageDevicesButton.classList.contains("hidden")
        ? elements.settingsButton
        : elements.errorManageDevicesButton
      ).focus();
    }
  });
  elements.refreshDevicesButton.addEventListener("click", () => void refreshDevices());
}

function openDevices(): void {
  if (!snapshot?.profile || communicationFailed) return;
  returnToSettingsAfterDevices = elements.settingsPanel.open;
  elements.settingsPanel.close();
  elements.devicesDialog.showModal();
  void refreshDevices();
}

// Browser-level confirm() can suspend an extension popup. Keep confirmation in
// the document so messages, cancellation and account changes remain responsive.
function confirmAction(title: string, description: string): Promise<boolean> {
  const dialog = elements.confirmationDialog;
  if (dialog.open) return Promise.resolve(false);
  setText(elements.confirmationTitle, title);
  setText(elements.confirmationMessage, description);
  setText(elements.confirmationAcceptButton, title);
  dialog.returnValue = "cancel";
  dialog.showModal();
  elements.confirmationCancelButton.focus();
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "confirm"), {
      once: true,
    });
  });
}

async function refreshDevices(): Promise<void> {
  if (!snapshot?.profile || devicesRefreshPending) return;
  const epoch = accountEpoch;
  const pending = {};
  const action = ++devicesAction;
  devicesRefreshPending = pending;
  devicesFailure = null;
  renderDevices(snapshot);
  try {
    const response = await request({ type: "refresh_devices" });
    if (epoch !== accountEpoch || action !== devicesAction || response.superseded) return;
    devicesFailure = deviceFailure(response);
    renderSnapshot(response.snapshot);
  } finally {
    // A newer account or worker may already own a refresh of its own.
    if (devicesRefreshPending === pending) {
      devicesRefreshPending = false;
      renderDevices(snapshot);
    }
  }
}

function deviceFailure(response: PopupResponse): DeviceFailure | null {
  return response.ok || response.effectConfirmed
    ? null
    : {
        transport: response.transportFailed === true,
        code: response.commandError ?? response.snapshot.error ?? "unknown_error",
        retryAfter: response.commandRetryAfterSeconds ?? null,
      };
}

/** Another account or worker: the refresh still owed by the previous one blocks nothing. */
export function releaseDevices(): void {
  devicesRefreshPending = false;
}

/** Another account: the failures reported for the previous one are forgotten. */
export function resetDevices(): void {
  ++devicesAction;
  devicesFailure = null;
  deviceRefusals.clear();
}

/** No account any more: the dialog closes for good, without going back to the settings. */
export function clearDevices(): void {
  returnToSettingsAfterDevices = false;
  elements.devicesDialog.close();
  elements.deviceList.replaceChildren();
  renderedDevices = "";
  setText(elements.deviceCount, "");
}

export function nameCurrentBrowser(name: string): void {
  currentBrowserName = name;
  renderedDevices = "";
  if (snapshot?.profile) renderDevices(snapshot);
}

export function renderDevices(next: AppSnapshot): void {
  const limit = next.deviceLimit;
  const quotaUnknown = limit === null || next.deviceListIncomplete;
  // Only a complete list can establish that a refused device has since gone.
  if (!quotaUnknown) {
    for (const deviceId of deviceRefusals.keys())
      if (!next.devices.some((device) => device.deviceId === deviceId))
        deviceRefusals.delete(deviceId);
  }
  const refreshing = Boolean(devicesRefreshPending);
  // Every failure which still stands is reported, each reason once.
  const failures = [
    ...new Set(
      [...(devicesFailure ? [devicesFailure] : []), ...deviceRefusals.values()].map((failure) =>
        failure.transport
          ? message("extensionCommunicationError")
          : errorMessage(failure.code, failure.retryAfter),
      ),
    ),
  ].join("\n");
  const devicesText = [failures, abandonedNotice(next, ["delete_device"])]
    .filter(Boolean)
    .join("\n");
  elements.devicesError.classList.toggle("hidden", !devicesText);
  // An alert is read when it is written: it is written when it changes.
  setText(elements.devicesError, devicesText);
  setText(
    elements.deviceCount,
    quotaUnknown
      ? message(refreshing ? "deviceQuotaLoading" : "deviceQuotaUnknown")
      : message("deviceCount", [
          formatCount(next.devices.length, locale),
          formatCount(limit, locale),
        ]),
  );
  setDisabled(elements.refreshDevicesButton, refreshing || isBusy(next.status));
  elements.refreshDevicesButton.classList.toggle("refreshing", refreshing);
  elements.refreshDevicesButton.setAttribute("aria-busy", String(refreshing));
  // As for the locations: rows are built for a list which is shown. The dialog renders
  // its list when it opens, with the refresh it starts.
  if (!elements.devicesDialog.open) return;
  const listKey = JSON.stringify([
    locale,
    accountEpoch,
    next.devices,
    next.currentDeviceId,
    isBusy(next.status) && next.status,
    // Only the empty list renders a loading message. Keep the original buttons
    // for the browser to restore focus when a confirmation closes.
    next.devices.length === 0 && refreshing,
    next.devices.length === 0 && quotaUnknown,
    [...deviceDeletions],
  ]);
  if (listKey === renderedDevices) return;
  const entries = buildDeviceRows();
  renderedDevices = listKey;
  replaceListChildren(elements.deviceList, entries, devicesFocusFallback());

  function buildDeviceRows(): HTMLElement[] {
    const rows: HTMLElement[] = [];
    if (next.devices.length === 0) {
      if (refreshing || !quotaUnknown) {
        const empty = document.createElement("p");
        empty.className = "muted";
        empty.textContent = refreshing ? message("loadingDevices") : message("noDevices");
        rows.push(empty);
      }
      return rows;
    }
    const displayNames = deviceRowNames(next);
    for (const device of next.devices)
      rows.push(
        deviceElement(
          device,
          next,
          displayNames.get(device.deviceId) ?? displayDeviceName(device, next.currentDeviceId),
        ),
      );
    return rows;
  }
}

function displayDeviceName(device: Device, currentDeviceId: string | null): string {
  const currentLabel =
    currentBrowserName === "Firefox"
      ? message("deviceKindFirefox")
      : currentBrowserName === "Browser"
        ? message("deviceKindBrowser")
        : currentBrowserName;
  return deviceDisplayName(device, currentDeviceId, currentLabel, message("deviceKindBrowser"));
}

function deviceElement(device: Device, state: AppSnapshot, displayName: string): HTMLElement {
  const article = document.createElement("article");
  article.className = "device-item";
  const head = document.createElement("div");
  head.className = "device-head";
  const title = document.createElement("p");
  title.className = "device-name";
  title.append(isolatedText(displayName));
  if (device.deviceId === state.currentDeviceId) {
    const current = document.createElement("span");
    current.className = "device-current";
    current.textContent = message("currentDevice");
    title.append(current);
  }
  const kind = document.createElement("p");
  kind.className = "device-meta";
  kind.textContent = message(
    deviceKindMessageKey(device, state.currentDeviceId, currentBrowserName),
  );
  const created = document.createElement("p");
  created.className = "device-meta";
  created.textContent = message("deviceCreatedOn", [dateFormat.format(new Date(device.createdAt))]);
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "delete-device-button";
  remove.dataset.focusKey = device.deviceId;
  remove.textContent = message("deleteDevice");
  remove.setAttribute("aria-label", deviceAccessibleName(message("deleteDevice"), displayName));
  const deletionKey = JSON.stringify([accountEpoch, device.deviceId]);
  remove.disabled = deviceIsHeld(device.deviceId, state) || deviceDeletions.has(deletionKey);
  remove.setAttribute("aria-busy", String(deviceDeletions.has(deletionKey)));
  remove.addEventListener("click", () => void deleteDevice(device.deviceId, deletionKey, remove));
  head.append(title);
  article.append(head, kind, created, remove);
  return article;
}

function deviceRowNames(next: AppSnapshot): ReadonlyMap<string, string> {
  return deviceDisplayNames(
    next.devices,
    (device) => displayDeviceName(device, next.currentDeviceId),
    locale,
    (device) => message(deviceKindMessageKey(device, next.currentDeviceId, currentBrowserName)),
  );
}

/** What takes the focus of a device which left the list. */
function devicesFocusFallback(): HTMLElement {
  return elements.refreshDevicesButton.disabled
    ? elements.closeDevicesButton
    : elements.refreshDevicesButton;
}

function restoreDeviceFocus(deviceId: string, remove: HTMLButtonElement, epoch: number): void {
  // A real list change can detach the dialog's native focus target.
  // Leave any focus the user already moved elsewhere alone.
  if (
    epoch === accountEpoch &&
    !remove.isConnected &&
    elements.devicesDialog.open &&
    !elements.confirmationDialog.open &&
    (document.activeElement === document.body ||
      document.activeElement === elements.devicesDialog ||
      elements.confirmationDialog.contains(document.activeElement))
  ) {
    const replacement = Array.from(
      elements.deviceList.querySelectorAll<HTMLButtonElement>("button[data-focus-key]"),
    ).find((button) => !button.disabled && button.dataset.focusKey === deviceId);
    (replacement ?? devicesFocusFallback()).focus({ preventScroll: true });
  }
}

async function deleteDevice(
  deviceId: string,
  deletionKey: string,
  remove: HTMLButtonElement,
): Promise<void> {
  const current = snapshot;
  const currentDevice = current?.devices.find((device) => device.deviceId === deviceId);
  if (
    !current?.profile ||
    deviceIsHeld(deviceId, current) ||
    !currentDevice ||
    deviceDeletions.has(deletionKey)
  )
    return;
  const epoch = accountEpoch;
  const confirmationLocale = locale;
  const displayNames = deviceRowNames(current);
  const confirmationDisplayName =
    displayNames.get(deviceId) ?? displayDeviceName(currentDevice, current.currentDeviceId);
  if (
    !(await confirmAction(
      message("deleteDevice"),
      message("confirmDeleteDevice", [confirmationDisplayName]),
    ))
  ) {
    restoreDeviceFocus(deviceId, remove, epoch);
    return;
  }
  const latest = deletionTargetAfterConfirmation();
  if (!latest) return;
  const currentDisplayNames = deviceRowNames(latest);
  // What was confirmed is not what would be deleted, or cannot be deleted now.
  if (
    locale !== confirmationLocale ||
    deviceIsHeld(deviceId, latest) ||
    currentDisplayNames.get(deviceId) !== confirmationDisplayName
  ) {
    setAbandoned(
      abandonedCommand({ type: "delete_device", deviceId }, latest.profile?.userId ?? null, false),
    );
    renderDevices(latest);
    return;
  }
  if (document.activeElement === remove) devicesFocusFallback().focus({ preventScroll: true });
  await sendDeviceDeletion(deviceId, deletionKey);

  function deletionTargetAfterConfirmation(): AppSnapshot | null {
    // Nothing is left to delete, or this account has nothing to do with it any more.
    if (
      epoch !== accountEpoch ||
      !snapshot?.profile ||
      !snapshot.devices.some((device) => device.deviceId === deviceId) ||
      deviceDeletions.has(deletionKey)
    )
      return null;
    return snapshot;
  }
}

function sendDeviceDeletion(deviceId: string, deletionKey: string): Promise<void> {
  let epoch = accountEpoch;
  let deletion = deletionKey;
  const sending = () => {
    deviceDeletions.delete(deletion);
    epoch = accountEpoch;
    deletion = JSON.stringify([epoch, deviceId]);
    ++devicesAction;
    deviceDeletions.add(deletion);
    devicesFailure = null;
    deviceRefusals.delete(deviceId);
    if (snapshot) renderDevices(snapshot);
  };
  sending();
  return request({ type: "delete_device", deviceId }, undefined, sending)
    .then((response) => {
      if (epoch !== accountEpoch || response.superseded) return;
      // The outcome of this deletion is its own: a refresh or another deletion started
      // before this reply neither hides its refusal nor is hidden by its success.
      const failure = deviceFailure(response);
      // A failure which left the device listed stays reported until it is gone. One
      // which followed its removal names no device: the next device command replaces it.
      const listed = response.snapshot.devices.some((device) => device.deviceId === deviceId);
      if (failure && listed) deviceRefusals.set(deviceId, failure);
      else if (failure) devicesFailure = failure;
      renderSnapshot(response.snapshot);
    })
    .finally(() => {
      deviceDeletions.delete(deletion);
      if (epoch === accountEpoch && snapshot) renderDevices(snapshot);
    });
}
