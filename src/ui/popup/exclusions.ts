// SPDX-License-Identifier: MPL-2.0

import type { ExtensionRequest } from "../../core/shared/messages";
import type { AppErrorCode } from "../../core/shared/state";
import {
  MAX_SITE_EXCLUSIONS,
  normalizeSiteExclusion,
  type SiteExclusion,
} from "../../core/shared/site-exclusions";
import type { PopupSnapshot } from "./snapshot";
import { exclusionRefusal, exclusionRetry, type ExclusionIntent } from "./exclusion-retry";
import { exclusionsUnread } from "./recovery";
import { formatCount, setContent, setDisabled, setText } from "./dom";
import {
  snapshot,
  accountEpoch,
  locale,
  message,
  errorMessage,
  isolatedText,
  request,
  renderSnapshot,
  type PopupResponse,
} from "./context";
import { elements } from "./elements";
import { replaceListChildren } from "./list-rows";

let returnToSettingsAfterExclusions = false;
export let exclusionRequestPending = false;
export let exclusionRequestFailed = false;
let exclusionConflict = false;
/** What the worker answered to the change which failed last, when it gave a cause. */
let exclusionCommandError: AppErrorCode | null = null;
let failedExclusionIntent: ExclusionIntent | null = null;
let submittedExclusionDraft: { value: string; includeSubdomains: boolean } | null = null;
let renderedExclusions = "";

export function bindExclusionEvents(): void {
  elements.manageExclusionsButton.addEventListener("click", () => {
    if (!snapshot?.siteExclusionsAvailable) return;
    elements.settingsPanel.close();
    returnToSettingsAfterExclusions = true;
    elements.exclusionsDialog.showModal();
    // The list is built now that it is shown; this is the only way the dialog opens.
    renderSiteExclusions(snapshot);
    elements.exclusionInput.focus();
  });
  elements.closeExclusionsButton.addEventListener("click", () => elements.exclusionsDialog.close());
  elements.exclusionsDialog.addEventListener("close", () => {
    const returnToSettings = returnToSettingsAfterExclusions;
    returnToSettingsAfterExclusions = false;
    if (returnToSettings && !elements.settingsPanel.open) {
      elements.settingsPanel.showModal();
      elements.manageExclusionsButton.focus();
    }
  });
  elements.exclusionInput.addEventListener("input", renderExclusionPreview);
  elements.exclusionSubdomains.addEventListener("change", renderExclusionPreview);
  elements.exclusionsEnabled.addEventListener("change", () => {
    if (!snapshot) return;
    void updateSiteExclusions(
      elements.exclusionsEnabled.checked,
      snapshot.siteExclusions.saved.entries,
    );
  });
  elements.exclusionForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const entry = exclusionCandidate();
    if (!snapshot || !entry || elements.addExclusionButton.disabled) return;
    const saved = snapshot.siteExclusions.saved;
    void updateSiteExclusions(
      saved.entries.length === 0 || saved.enabled,
      [...saved.entries, entry],
      {
        value: elements.exclusionInput.value,
        includeSubdomains: elements.exclusionSubdomains.checked,
      },
    );
  });
  elements.retryExclusionsButton.addEventListener("click", () => {
    void sendExclusionsUpdate({ type: "retry_site_exclusions" }, true);
  });
}

async function updateSiteExclusions(
  enabled: boolean,
  entries: SiteExclusion[],
  draft: typeof submittedExclusionDraft = null,
): Promise<boolean> {
  if (
    !snapshot?.siteExclusionsAvailable ||
    exclusionRequestPending ||
    snapshot.siteExclusions.pending
  )
    return false;
  failedExclusionIntent = {
    base: structuredClone(snapshot.siteExclusions.saved),
    target: structuredClone({ enabled, entries }),
  };
  submittedExclusionDraft = draft;
  return sendExclusionsUpdate({
    type: "update_site_exclusions",
    expectedRevision: snapshot.siteExclusions.saved.revision,
    enabled,
    entries,
  });
}

export async function sendExclusionsUpdate(
  update: Extract<ExtensionRequest, { type: "update_site_exclusions" | "retry_site_exclusions" }>,
  recheck = false,
): Promise<boolean> {
  if (!snapshot?.siteExclusionsAvailable || exclusionRequestPending) return false;
  const epoch = accountEpoch;
  const expectedUserId = snapshot.profile?.userId ?? null;
  exclusionRequestPending = true;
  exclusionRequestFailed = false;
  exclusionConflict = false;
  exclusionCommandError = null;
  renderSiteExclusions(snapshot);
  try {
    if (recheck) {
      const current = await request({ type: "get_snapshot" });
      const retry = prepareRetry(current);
      if (typeof retry === "boolean") return retry;
      update = retry;
    }
    // The request is over when its reply is here. That reply is rendered as such: a
    // list which it empties gives its focus to the field, which a request still shown
    // as pending would leave disabled.
    const response = await request({ ...update, expectedUserId }, () => {
      if (epoch === accountEpoch) exclusionRequestPending = false;
    });
    if (epoch !== accountEpoch) return false;
    const applied = exclusionsApplied(response);
    exclusionRequestFailed = !applied;
    exclusionCommandError = applied ? null : (response.commandError ?? null);
    if (applied) completeExclusionIntent();
    renderSnapshot(response.snapshot);
    return applied;
  } finally {
    if (epoch === accountEpoch) {
      exclusionRequestPending = false;
      renderSiteExclusions(snapshot);
    }
  }

  function prepareRetry(current: PopupResponse): typeof update | boolean {
    if (epoch !== accountEpoch) return false;
    if (!current.ok || current.transportFailed || !current.snapshot.siteExclusionsAvailable) {
      exclusionRequestFailed = true;
      return false;
    }
    const retry = exclusionRetry(failedExclusionIntent, current.snapshot.siteExclusions);
    if (retry.type === "conflict") {
      // The reported intent is abandoned, never resent: the next retry resumes the
      // worker's own policy, as a popup opened afterwards does.
      failedExclusionIntent = null;
      submittedExclusionDraft = null;
      exclusionConflict = true;
      exclusionRequestFailed = true;
      return false;
    }
    if (retry.type === "complete") {
      completeExclusionIntent();
      return true;
    }
    return retry;
  }

  function exclusionsApplied(response: PopupResponse): boolean {
    const policy = response.snapshot.siteExclusions;
    return (
      (response.ok || response.effectConfirmed === true) &&
      !response.superseded &&
      response.snapshot.siteExclusionsAvailable &&
      !policy.pending &&
      !policy.error &&
      policy.saved.revision === policy.applied.revision &&
      (update.type !== "update_site_exclusions" ||
        policy.saved.revision > update.expectedRevision) &&
      (!failedExclusionIntent || exclusionRetry(failedExclusionIntent, policy).type === "complete")
    );
  }
}

/** A new account can have the same policy and revision as the previous account. */
export function resetExclusions(): void {
  failedExclusionIntent = null;
  submittedExclusionDraft = null;
  exclusionRequestPending = false;
  exclusionRequestFailed = false;
  exclusionConflict = false;
  exclusionCommandError = null;
  elements.exclusionInput.value = "";
  elements.exclusionSubdomains.checked = true;
  setText(elements.exclusionPreview, "");
}

function completeExclusionIntent(): void {
  if (
    submittedExclusionDraft?.value === elements.exclusionInput.value &&
    elements.exclusionSubdomains.checked === submittedExclusionDraft.includeSubdomains
  ) {
    elements.exclusionInput.value = "";
    elements.exclusionSubdomains.checked = true;
    queueMicrotask(() => {
      if (!elements.exclusionsDialog.open || elements.exclusionInput.disabled) return;
      // Repeated entry is convenient until the user has moved to another control.
      const active = document.activeElement;
      if (active === null || active === document.body || active === elements.addExclusionButton)
        elements.exclusionInput.focus();
    });
  }
  failedExclusionIntent = null;
  submittedExclusionDraft = null;
  exclusionRequestFailed = false;
  exclusionConflict = false;
  exclusionCommandError = null;
}

function exclusionCandidate(): SiteExclusion | null {
  try {
    return normalizeSiteExclusion(
      elements.exclusionInput.value,
      elements.exclusionSubdomains.checked,
    );
  } catch {
    return null;
  }
}

function renderExclusionPreview(): void {
  const input = elements.exclusionInput.value.trim();
  const entry = input ? exclusionCandidate() : null;
  const saved = snapshot?.siteExclusions.saved;
  // The address alone: the list can hold a site which could no longer be added with its
  // subdomains, and typing it again is a repetition, not a mistake.
  let address: string | null = null;
  try {
    if (input) address = normalizeSiteExclusion(input, false).domain;
  } catch {
    // Not the address of a site: there is no entry either.
  }
  const duplicate = saved?.entries.some(({ domain }) => domain === address) ?? false;
  const limit = (saved?.entries.length ?? 0) >= MAX_SITE_EXCLUSIONS;
  const error = limit
    ? "siteExclusionsLimit"
    : duplicate
      ? "siteExclusionDuplicate"
      : input && !entry
        ? "siteExclusionInvalid"
        : "";
  elements.exclusionPreview.classList.toggle("hidden", entry === null);
  setContent(elements.exclusionPreview, JSON.stringify([locale, entry?.domain]), () => {
    if (!entry) return [];
    const marker = "\uFFFC";
    const parts = message("siteExclusionPreview", [marker]).split(marker);
    return parts.flatMap((part, index) =>
      index > 0 ? [isolatedText(entry.domain, "ltr"), part] : [part],
    );
  });
  elements.exclusionInputError.classList.toggle("hidden", !error);
  setText(elements.exclusionInputError, error ? message(error) : "");
  elements.exclusionInput.setAttribute("aria-invalid", String(Boolean(input && error)));
  setDisabled(
    elements.addExclusionButton,
    !snapshot ||
      !entry ||
      Boolean(error) ||
      exclusionRequestPending ||
      snapshot.siteExclusions.pending,
  );
}

export function renderSiteExclusions(next: PopupSnapshot): void {
  setDisabled(elements.manageExclusionsButton, !next.siteExclusionsAvailable);
  const preferencesReset =
    next.siteExclusionsAvailable && next.siteExclusions.recoveryNotice === "preferences_reset";
  elements.exclusionsRecoveryNotice.classList.toggle("hidden", !preferencesReset);
  elements.exclusionsDialogRecoveryNotice.classList.toggle("hidden", !preferencesReset);
  if (!next.siteExclusionsAvailable) {
    setText(elements.exclusionsSummary, message("siteExclusionsReloadRequired"));
    elements.exclusionsDialog.close();
    return;
  }
  const state = next.siteExclusions;
  const saved = state.saved;
  const busy = exclusionRequestPending || state.pending;
  const unread = exclusionsUnread(state);
  // As for the ad blocker, the choice on its way is shown until its reply.
  const wanted = exclusionRequestPending ? failedExclusionIntent?.target : null;
  elements.exclusionsEnabled.checked = (wanted ?? saved).enabled;
  setDisabled(elements.exclusionsEnabled, busy || saved.entries.length === 0);
  elements.exclusionsEnabled.setAttribute("aria-busy", String(busy));
  const trouble = exclusionTrouble(state);
  elements.exclusionsError.classList.toggle("hidden", !trouble);
  setText(elements.exclusionsErrorMessage, trouble);
  setDisabled(
    elements.retryExclusionsButton,
    exclusionRequestPending || (state.pending && !state.error),
  );
  renderExclusionSummary();
  setDisabled(elements.exclusionInput, busy);
  setDisabled(elements.exclusionSubdomains, busy);
  renderExclusionPreview();
  // As for the locations: a closed dialog keeps its rows until the next opening.
  if (!elements.exclusionsDialog.open) return;
  const listKey = JSON.stringify([locale, saved.entries, busy]);
  if (listKey === renderedExclusions) return;
  const rows = saved.entries.map((entry) => {
    const row = document.createElement("article");
    row.className = "exclusion-row";
    const info = document.createElement("div");
    const domain = document.createElement("p");
    domain.className = "exclusion-domain";
    domain.dir = "ltr";
    domain.textContent = entry.domain;
    const scope = document.createElement("p");
    scope.className = "exclusion-scope";
    scope.textContent = message(
      entry.includeSubdomains ? "siteExclusionScopeSubdomains" : "siteExclusionScopeExact",
    );
    info.append(domain, scope);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "exclusion-remove";
    remove.dataset.focusKey = entry.domain;
    remove.textContent = "×";
    const label = message("siteExclusionRemove", [entry.domain]);
    remove.setAttribute("aria-label", label);
    remove.title = label;
    // Unavailable, not disabled: a disabled button loses the keyboard focus, which the
    // one pressed must keep until the list says what became of its site.
    remove.setAttribute("aria-disabled", String(busy));
    remove.addEventListener("click", () => {
      if (!snapshot || exclusionRequestPending || snapshot.siteExclusions.pending) return;
      const current = snapshot.siteExclusions.saved;
      const entries = current.entries.filter(({ domain }) => domain !== entry.domain);
      void updateSiteExclusions(entries.length > 0 && current.enabled, entries);
    });
    row.append(info, remove);
    return row;
  });
  renderedExclusions = listKey;
  // The focus of a site which left goes to its neighbour, and to the field when it
  // was the last one.
  replaceListChildren(
    elements.exclusionsList,
    rows,
    elements.exclusionInput.disabled ? elements.closeExclusionsButton : elements.exclusionInput,
    true,
  );

  function renderExclusionSummary(): void {
    const stateKey = busy
      ? state.error
        ? "siteExclusionsInterrupted"
        : "siteExclusionsPending"
      : saved.enabled && saved.entries.length > 0
        ? "siteExclusionsOn"
        : "siteExclusionsOff";
    // The list which could not be read is not an empty one, nor one which is turned off.
    setText(elements.exclusionsState, unread ? "" : message(stateKey));
    const count = formatCount(saved.entries.length, locale);
    setText(
      elements.exclusionsSummary,
      unread
        ? trouble
        : message(busy ? stateKey : saved.enabled ? "siteExclusionsSummary" : "siteExclusionsOff", [
            count,
          ]),
    );
    setText(
      elements.exclusionsCount,
      unread
        ? ""
        : message("siteExclusionsCount", [count, formatCount(MAX_SITE_EXCLUSIONS, locale)]),
    );
    elements.exclusionsEmpty.classList.toggle("hidden", unread || saved.entries.length > 0);
  }
}

/** Why the exclusions are not what was asked for, or nothing. */
export function exclusionTrouble(state: PopupSnapshot["siteExclusions"]): string {
  if (exclusionConflict) return message("siteExclusionsConflict");
  // A refusal which names what to change (a permission, another extension) says so here:
  // "check your settings" alone leaves the user without the one thing to do.
  const refusal = exclusionRefusal(exclusionCommandError);
  if (refusal) return errorMessage(refusal, null);
  if (exclusionsUnread(state)) return message("error_storage_unavailable");
  return exclusionRequestFailed || state.error ? message("siteExclusionsSaveError") : "";
}
