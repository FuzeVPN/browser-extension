// SPDX-License-Identifier: MPL-2.0

import { extensionApi } from "@platform/bridge";
import type { Location } from "../../core/api/types";
import type { ExtensionRequest } from "../../core/shared/messages";
import type { AppErrorCode, AppSnapshot } from "../../core/shared/state";
import { countryLabel } from "./country-label";
import { buildLocationGroups, chooseGroupLocation } from "./location-groups";
import { locationDisplayNames } from "./location-state";
import { matchesLocationSearch, normalizeLocationSearch } from "./location-search";
import { countryFlagPath } from "../../core/shared/country-flags";
import { LOCATION_DIALOG_COMMANDS } from "./abandoned-command";
import { formatCount, offerFocus, setDisabled, setText } from "./dom";
import { elements } from "./elements";
import {
  snapshot,
  accountEpoch,
  locale,
  countryNames,
  message,
  errorMessage,
  isBusy,
  abandonedNotice,
  standingControl,
  request,
  renderSnapshot,
  type PopupResponse,
  type PendingRequest,
} from "./context";
import { replaceListChildren } from "./list-rows";

type LocationFailure = AppErrorCode | "save" | "transport";
let locationFilter: "all" | "favorites" | "recent" = "all";
let locationPreferenceFailure: LocationFailure | null = null;
// Retrying a favorite reveals any unresolved selection failure in this dialog.
let locationFavoriteFailure: LocationFailure | null = null;
let locationsRefreshPending: PendingRequest = false;
let locationsRefreshFailed = false;
let automaticSelectionPending: PendingRequest = false;
let locationSelectionPending = false;
const expandedLocationCountries = new Set<string>();
const expandedLocationCities = new Set<string>();
let locationSelectionRequest = 0;
let locationDialogEpoch = 0;
const favoriteChanges = new Set<string>();
let renderedLocations = "";

export function bindLocationEvents(): void {
  elements.changeLocationButton.addEventListener("click", () => {
    // A failure which arrived after the dialog was closed belongs to no action here.
    locationPreferenceFailure = null;
    locationFavoriteFailure = null;
    elements.locationDialog.showModal();
    ++locationDialogEpoch;
    // The list is built now that it is shown; this is the only way the dialog opens.
    if (snapshot) renderLocations(snapshot);
    elements.locationSearch.focus();
    void refreshLocations();
  });
  elements.refreshLocationsButton.addEventListener("click", () => void refreshLocations());
  elements.locationSearch.addEventListener("input", () => {
    if (snapshot) renderLocations(snapshot);
  });
  for (const [filter, button] of locationFilters()) {
    button.addEventListener("click", () => {
      locationFilter = filter;
      if (snapshot) renderLocations(snapshot);
    });
  }
  elements.automaticLocationButton.addEventListener("click", selectAutomaticLocation);
  elements.closeLocationButton.addEventListener("click", () => elements.locationDialog.close());
  elements.locationDialog.addEventListener("close", () => {
    // The browser gives the focus back to the button which opened the dialog, unless a
    // change under way keeps that button disabled. The row pressed last then still has it,
    // until the next frame.
    if (!elements.changeLocationButton.disabled) return;
    const left = document.activeElement as HTMLElement | null;
    if (elements.locationDialog.contains(left)) left?.blur();
    offerFocus(standingControl());
  });
}

async function refreshLocations(): Promise<void> {
  if (!snapshot?.profile || locationsRefreshPending) return;
  const epoch = accountEpoch;
  const pending = {};
  locationsRefreshPending = pending;
  locationsRefreshFailed = false;
  renderLocations(snapshot);
  try {
    const response = await request({ type: "refresh_locations" });
    if (epoch !== accountEpoch || response.stale || response.superseded) return;
    locationsRefreshFailed = !response.ok;
  } finally {
    // A newer account or worker may already own a refresh of its own. A reply from the
    // replacement worker releases the marker itself, yet its stored result must be shown.
    if (locationsRefreshPending === pending) locationsRefreshPending = false;
    if (epoch === accountEpoch) renderLocations(snapshot);
  }
}

function locationCommandFailure(response: PopupResponse): typeof locationPreferenceFailure {
  if (response.ok || response.effectConfirmed) return null;
  if (response.commandError === "request_timeout") return response.commandError;
  if (response.transportFailed) return "transport";
  return response.commandError ?? response.snapshot.error ?? "save";
}

/** Another account or worker: the replies still owed by the previous one block nothing. */
export function releaseLocations(): void {
  locationsRefreshPending = false;
  automaticSelectionPending = false;
}

/** Another account: what the dialog said or unfolded for the previous one is forgotten. */
export function resetLocations(): void {
  ++locationSelectionRequest;
  locationPreferenceFailure = null;
  locationFavoriteFailure = null;
  locationsRefreshFailed = false;
  locationSelectionPending = false;
  expandedLocationCountries.clear();
  expandedLocationCities.clear();
}

/** A catalogue which could be read answers the failure of an earlier refresh. */
export function confirmCatalogue(): void {
  locationsRefreshFailed = false;
}

/** No account any more: the dialog closes and starts afresh for the next one. */
export function clearLocations(): void {
  elements.locationDialog.close();
  elements.locationList.replaceChildren();
  renderedLocations = "";
  elements.locationSearch.value = "";
  locationFilter = "all";
  locationPreferenceFailure = null;
  locationFavoriteFailure = null;
}

export function renderLocations(next: AppSnapshot): void {
  const loading = next.locationsStatus === "loading" || Boolean(locationsRefreshPending);
  // A refresh in flight replaces the failure of the previous one: never both at once.
  const failed = !loading && (next.locationsStatus === "error" || locationsRefreshFailed);
  const unknown = next.locations.length === 0 && next.locationsStatus !== "ready";
  renderLoadingStatus();
  const preferences = next.locationPreferences;
  const query = elements.locationSearch.value;
  const search = normalizeLocationSearch(query, locale).split(/\s+/).filter(Boolean);
  const hierarchical = locationFilter === "all" && search.length === 0;
  renderFilters();
  const failureText = locationFailureText();
  elements.locationPreferenceError.classList.toggle("hidden", !failureText);
  setText(elements.locationPreferenceError, failureText);
  // A closed dialog keeps its rows and flags until the next opening.
  if (!elements.locationDialog.open) return;
  const listKey = JSON.stringify([
    locale,
    accountEpoch,
    next.locations,
    // The end of a refresh must leave any row being pressed in place.
    unknown,
    preferences,
    next.selectedLocationId,
    isBusy(next.status),
    locationFilter,
    query,
    [...favoriteChanges],
    [...expandedLocationCountries],
    [...expandedLocationCities],
  ]);
  if (listKey === renderedLocations) return;
  const favoriteIds = new Set(preferences.favoriteIds);
  const visible = visibleLocations(next, favoriteIds, query, search.length > 0);
  elements.locationEmpty.classList.toggle("hidden", visible.length > 0 || unknown);
  setText(elements.locationEmpty, message(emptyLocationKey(next, search.length > 0)));
  const rows: HTMLElement[] = hierarchical
    ? buildLocationGroups(visible, locale).map((group) =>
        locationCountryGroup(group, next, favoriteIds),
      )
    : visible.map((location) => locationServerRow(location, next, favoriteIds));
  // An empty catalogue being restored cannot distinguish retired servers from saved ones.
  if (!unknown && locationFilter === "favorites" && search.length === 0) {
    rows.push(
      ...(preferences.unavailableFavoriteIds ?? []).map((id, index) =>
        unavailableFavoriteRow(id, index),
      ),
    );
  }
  const fallback =
    locationFilters().find(([filter]) => filter === locationFilter)?.[1] ??
    elements.closeLocationButton;
  renderedLocations = listKey;
  replaceListChildren(elements.locationList, rows, fallback);

  function renderLoadingStatus(): void {
    setDisabled(elements.refreshLocationsButton, loading || !next.profile);
    elements.refreshLocationsButton.setAttribute("aria-busy", String(loading));
    const refreshLabel = message(loading ? "refreshingLocations" : "refreshLocations");
    elements.refreshLocationsButton.setAttribute("aria-label", refreshLabel);
    elements.refreshLocationsButton.title = refreshLabel;
    elements.refreshLocationsButton.classList.toggle("refreshing", loading);
    elements.locationList.setAttribute("aria-busy", String(loading));
    elements.locationLoadStatus.classList.toggle("hidden", !loading && !failed);
    // Read out only: shown, it would move the rows which are already there.
    elements.locationLoadStatus.classList.toggle("sr-only", loading && next.locations.length > 0);
    setText(
      elements.locationLoadStatus,
      message(failed ? "locationsRefreshError" : "refreshingLocations"),
    );
  }

  function renderFilters(): void {
    elements.locationHierarchyHelp.classList.toggle(
      "hidden",
      !hierarchical || !next.locations.length,
    );
    for (const [filter, button] of locationFilters()) {
      button.setAttribute("aria-pressed", String(filter === locationFilter));
    }
    elements.automaticLocationButton.setAttribute("aria-pressed", String(preferences.automatic));
    setDisabled(
      elements.automaticLocationButton,
      isBusy(next.status) || Boolean(automaticSelectionPending) || !next.locations.length,
    );
  }

  function locationFailureText(): string {
    const failure =
      locationFavoriteFailure ??
      locationPreferenceFailure ??
      (next.error === "server_full" || next.error === "capacity_unavailable" ? next.error : null);
    if (failure === "transport") return message("extensionCommunicationError");
    if (failure === "save") return message("locationSaveError");
    if (failure) return errorMessage(failure, next.retryAfterSeconds);
    // The banner is behind this dialog for as long as it is open.
    return abandonedNotice(next, LOCATION_DIALOG_COMMANDS);
  }
}

function visibleLocations(
  next: AppSnapshot,
  favoriteIds: ReadonlySet<string>,
  query: string,
  searching: boolean,
): Location[] {
  const preferences = next.locationPreferences;
  const recentIds = new Set(preferences.recentIds);
  const visible = next.locations.filter((location) => {
    if (locationFilter === "favorites" && !favoriteIds.has(location.id)) return false;
    if (locationFilter === "recent" && !recentIds.has(location.id)) return false;
    if (!searching) return true;
    const text = [
      location.displayName,
      locationLabel(location, next, true),
      location.city,
      countryLabel(location.countryCode, countryNames),
    ].join(" ");
    return matchesLocationSearch(text, location.countryCode, query, locale);
  });
  const rank = (location: Location): number => {
    if (locationFilter === "recent") return preferences.recentIds.indexOf(location.id);
    if (favoriteIds.has(location.id)) return -1;
    const recent = preferences.recentIds.indexOf(location.id);
    return recent >= 0 ? recent : preferences.recentIds.length;
  };
  visible.sort((left, right) => rank(left) - rank(right));
  return visible;
}

function emptyLocationKey(next: AppSnapshot, searching: boolean): string {
  const preferences = next.locationPreferences;
  // A failed read cannot establish that the account has no favorites.
  if (preferences.unavailable && locationFilter !== "all" && !searching)
    return "error_storage_unavailable";
  if (
    locationFilter === "favorites" &&
    !preferences.favoriteIds.length &&
    preferences.unavailableFavoriteIds?.length
  )
    return "noAvailableFavoriteLocations";
  if (!next.locations.length) return "noAvailableLocations";
  if (searching) return "noMatchingLocations";
  if (locationFilter === "favorites") return "noFavoriteLocations";
  if (locationFilter === "recent") return "noRecentLocations";
  return "noAvailableLocations";
}

function unavailableFavoriteRow(id: string, index: number): HTMLElement {
  const row = document.createElement("div");
  row.className = "location-row location-unavailable-favorite";
  const label = message("unavailableFavoriteLocation", [formatCount(index + 1, locale)]);
  const title = document.createElement("span");
  title.className = "location-unavailable-label";
  title.textContent = label;
  row.append(title, favoriteButton(id, label, true));
  return row;
}

function locationServerRow(
  location: Location,
  next: AppSnapshot,
  favoriteIds: ReadonlySet<string>,
): HTMLElement {
  const preferences = next.locationPreferences;
  const row = document.createElement("div");
  row.className = "location-row location-server-row";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "location-option";
  button.dataset.focusKey = location.id;
  const selected = location.id === next.selectedLocationId && !preferences.automatic;
  button.classList.toggle("selected", selected);
  button.setAttribute("aria-pressed", String(selected));
  const title = document.createElement("span");
  title.className = "option-title";
  title.dir = "auto";
  title.textContent = locationLabel(location, next, true);
  const country = document.createElement("span");
  country.className = "option-country";
  country.textContent = [countryLabel(location.countryCode, countryNames), location.city]
    .filter(Boolean)
    .join(" · ");
  // Nested rows hide the geography, but the control must still stand on its own.
  button.setAttribute("aria-label", `${title.textContent} · ${country.textContent}`);
  button.append(countryFlag(location.countryCode), title, country);
  // As for the exclusions: a disabled row would lose the keyboard focus of its own click.
  button.setAttribute("aria-disabled", String(isBusy(next.status)));
  button.addEventListener("click", () => selectLocation(location.id));
  row.append(
    button,
    favoriteButton(location.id, locationLabel(location, next), favoriteIds.has(location.id)),
  );
  return row;
}

function selectLocation(locationId: string): void {
  const current = snapshot;
  if (
    !current?.profile ||
    isBusy(current.status) ||
    !current.locations.some(({ id }) => id === locationId)
  )
    return;
  if (
    locationId === current.selectedLocationId &&
    !current.selectedLocationProvisional &&
    !current.locationPreferences.unavailable &&
    !locationSelectionPending &&
    !automaticSelectionPending &&
    !current.locationPreferences.automatic &&
    current.error !== "server_full" &&
    (!current.protected || locationId === current.activeLocationId)
  ) {
    elements.locationDialog.close();
    return;
  }
  sendLocationChoice({
    type: current.protected ? "change_location" : "select_location",
    locationId,
  });
}

function selectAutomaticLocation(): void {
  if (!snapshot?.profile || isBusy(snapshot.status) || automaticSelectionPending) return;
  sendLocationChoice({ type: "select_automatic_location" });
}

/** Sends a choice of location: only the last one tells its outcome, in the dialog it came from. */
function sendLocationChoice(
  command: Extract<
    ExtensionRequest,
    { type: "select_automatic_location" | "select_location" | "change_location" }
  >,
): void {
  const automatic = command.type === "select_automatic_location";
  const opening = locationDialogEpoch;
  const pending = {};
  let epoch = accountEpoch;
  let selection = locationSelectionRequest;
  const sending = () => {
    epoch = accountEpoch;
    selection = ++locationSelectionRequest;
    if (automatic) automaticSelectionPending = pending;
    locationSelectionPending = !automatic;
    locationPreferenceFailure = null;
    locationFavoriteFailure = null;
    // For a location, the list must not move up under a second click once the message leaves.
    if (automatic && snapshot) renderLocations(snapshot);
  };
  sending();
  void request(command, undefined, sending)
    .then((response) => {
      if (
        epoch !== accountEpoch ||
        opening !== locationDialogEpoch ||
        selection !== locationSelectionRequest ||
        response.superseded
      )
        return;
      locationPreferenceFailure = locationCommandFailure(response);
      if (response.ok || response.effectConfirmed) elements.locationDialog.close();
      renderSnapshot(response.snapshot);
    })
    .finally(() => {
      if (epoch === accountEpoch && selection === locationSelectionRequest)
        locationSelectionPending = false;
      // A newer account or worker may already own a selection of its own.
      if (automaticSelectionPending !== pending) return;
      automaticSelectionPending = false;
      if (snapshot) renderLocations(snapshot);
    });
}

function locationCountryGroup(
  group: ReturnType<typeof buildLocationGroups>[number],
  next: AppSnapshot,
  favoriteIds: ReadonlySet<string>,
): HTMLElement {
  const section = document.createElement("section");
  section.className = "location-country-group";
  section.dataset.countryCode = group.countryCode;
  const label = countryLabel(group.countryCode, countryNames);
  const content = document.createElement("div");
  content.className = "location-group-children location-cities";
  content.id = `location-cities-${encodeURIComponent(group.countryCode)}`;
  content.hidden = !expandedLocationCountries.has(group.countryCode);
  content.append(
    ...group.cities.map((city) => locationCityGroup(group.countryCode, city, next, favoriteIds)),
  );
  const row = document.createElement("div");
  row.className = "location-group-row";
  const select = locationGroupSelect(label, group.locations, next, "locationCountrySelect", () => {
    const current = snapshot;
    if (!current) return;
    const locations =
      buildLocationGroups(current.locations, locale).find(
        (currentGroup) => currentGroup.countryCode === group.countryCode,
      )?.locations ?? [];
    const selected = chooseGroupLocation(locations, current);
    if (selected) selectLocation(selected.id);
  });
  select.dataset.countryCode = group.countryCode;
  select.dataset.focusKey = `country:${group.countryCode}`;
  select.prepend(countryFlag(group.countryCode));
  row.append(
    select,
    locationDisclosure(
      `country:${group.countryCode}`,
      label,
      content,
      expandedLocationCountries,
      group.countryCode,
      "locationShowCities",
      "locationHideCities",
    ),
  );
  section.append(row, content);
  return section;
}

function locationCityGroup(
  countryCode: string,
  city: ReturnType<typeof buildLocationGroups>[number]["cities"][number],
  next: AppSnapshot,
  favoriteIds: ReadonlySet<string>,
): HTMLElement {
  const section = document.createElement("section");
  section.className = "location-city-group";
  section.dataset.cityKey = city.key;
  const onlyLocation = city.locations.length === 1 ? city.locations[0] : undefined;
  const label =
    city.city || (onlyLocation ? locationLabel(onlyLocation, next, true) : message("location"));
  const row = document.createElement("div");
  row.className = "location-group-row";
  const select = locationGroupSelect(label, city.locations, next, "locationCitySelect", () => {
    const current = snapshot;
    if (!current) return;
    const candidates =
      buildLocationGroups(current.locations, locale)
        .find((group) => group.countryCode === countryCode)
        ?.cities.find((group) => group.key === city.key)?.locations ?? [];
    const selected = chooseGroupLocation(candidates, current);
    if (selected) selectLocation(selected.id);
  });
  select.classList.add("location-city-select");
  select.dataset.countryCode = countryCode;
  select.dataset.cityKey = city.key;
  select.dataset.focusKey = `city:${city.key}`;
  row.append(select);
  if (onlyLocation) {
    const location = onlyLocation;
    row.classList.add("location-single-server");
    row.append(
      favoriteButton(location.id, locationLabel(location, next), favoriteIds.has(location.id)),
    );
    section.append(row);
  } else {
    const content = document.createElement("div");
    content.className = "location-group-children location-servers";
    content.id = `location-servers-${encodeURIComponent(city.key)}`;
    content.hidden = !expandedLocationCities.has(city.key);
    content.append(
      ...city.locations.map((location) => locationServerRow(location, next, favoriteIds)),
    );
    row.append(
      locationDisclosure(
        `city:${city.key}`,
        city.sharedName ? `${label} · ${countryLabel(countryCode, countryNames)}` : label,
        content,
        expandedLocationCities,
        city.key,
        "locationShowServers",
        "locationHideServers",
      ),
    );
    section.append(row, content);
  }
  return section;
}

function locationGroupSelect(
  label: string,
  locations: Location[],
  next: AppSnapshot,
  labelKey: string,
  select: () => void,
): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "location-option location-group-select";
  const first = locations[0];
  const target =
    labelKey === "locationCitySelect" && first
      ? `${label} · ${countryLabel(first.countryCode, countryNames)}`
      : label;
  button.title = message(labelKey, [target]);
  button.setAttribute("aria-label", button.title);
  // As for the exclusions: a disabled row would lose the keyboard focus of its own click.
  button.setAttribute("aria-disabled", String(isBusy(next.status)));
  const selected =
    !next.locationPreferences.automatic &&
    locations.some((location) => location.id === next.selectedLocationId);
  button.classList.toggle("selected", selected);
  button.setAttribute("aria-pressed", String(selected));
  const title = document.createElement("span");
  title.className = "option-title";
  title.dir = "auto";
  title.textContent = label;
  const count = document.createElement("span");
  count.className = "option-country";
  count.textContent = message("locationAvailableServers", [formatCount(locations.length, locale)]);
  if (first) {
    count.id = `${labelKey}-count-${encodeURIComponent(JSON.stringify(first.id))}`;
    button.setAttribute("aria-describedby", count.id);
  }
  button.append(title, count);
  button.addEventListener("click", select);
  return button;
}

function locationDisclosure(
  focusKey: string,
  label: string,
  content: HTMLElement,
  expanded: Set<string>,
  key: string,
  showKey: string,
  hideKey: string,
): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "location-disclosure";
  button.dataset.focusKey = `expand:${focusKey}`;
  button.setAttribute("aria-expanded", String(!content.hidden));
  button.setAttribute("aria-controls", content.id);
  const title = message(content.hidden ? showKey : hideKey, [label]);
  button.setAttribute("aria-label", title);
  button.title = title;
  const chevron = document.createElement("span");
  chevron.className = "location-chevron";
  chevron.setAttribute("aria-hidden", "true");
  button.append(chevron);
  button.addEventListener("click", () => {
    if (expanded.has(key)) expanded.delete(key);
    else expanded.add(key);
    if (snapshot) renderLocations(snapshot);
  });
  return button;
}

function favoriteButton(id: string, label: string, selected: boolean): HTMLButtonElement {
  const favorite = document.createElement("button");
  favorite.type = "button";
  favorite.className = "location-favorite";
  favorite.dataset.focusKey = `favorite:${id}`;
  favorite.setAttribute("aria-pressed", String(selected));
  const favoriteLabel = message(selected ? "removeFavorite" : "addFavorite", [label]);
  favorite.setAttribute("aria-label", favoriteLabel);
  favorite.title = favoriteLabel;
  favorite.textContent = selected ? "★" : "☆";
  const key = JSON.stringify([accountEpoch, id]);
  const pending = favoriteChanges.has(key);
  favorite.setAttribute("aria-disabled", String(pending));
  favorite.setAttribute("aria-busy", String(pending));
  favorite.addEventListener("click", () => {
    if (!snapshot?.profile || favoriteChanges.has(key)) return;
    let epoch = accountEpoch;
    const opening = locationDialogEpoch;
    let selection = locationSelectionRequest;
    let change = key;
    const current = () =>
      epoch === accountEpoch &&
      opening === locationDialogEpoch &&
      selection === locationSelectionRequest;
    const sending = () => {
      favoriteChanges.delete(change);
      epoch = accountEpoch;
      selection = locationSelectionRequest;
      change = JSON.stringify([epoch, id]);
      favoriteChanges.add(change);
      // A new toggle replaces the failure of an earlier one, never a refused selection.
      locationFavoriteFailure = null;
      if (snapshot) renderLocations(snapshot);
    };
    const preferences = snapshot.locationPreferences;
    const value = ![
      ...preferences.favoriteIds,
      ...(preferences.unavailableFavoriteIds ?? []),
    ].includes(id);
    sending();
    void request(
      { type: "set_location_favorite", locationId: id, favorite: value },
      undefined,
      sending,
    )
      .then((response) => {
        if (!current() || response.superseded) return;
        const failure = locationCommandFailure(response);
        if (failure) locationFavoriteFailure = failure;
        renderSnapshot(response.snapshot);
      })
      .finally(() => {
        favoriteChanges.delete(change);
        if (epoch === accountEpoch && snapshot) renderLocations(snapshot);
      });
  });
  return favorite;
}

function locationFilters(): ["all" | "favorites" | "recent", HTMLButtonElement][] {
  return [
    ["all", elements.allLocationsFilter],
    ["favorites", elements.favoriteLocationsFilter],
    ["recent", elements.recentLocationsFilter],
  ];
}

export function locationLabel(location: Location, next: AppSnapshot, serverOnly = false): string {
  const fallback = message("location");
  const name =
    locationDisplayNames(next.locations, locale, fallback).get(location.id) ??
    (location.displayName.trim() || location.city.trim() || fallback);
  if (serverOnly) return name;
  const country = countryLabel(location.countryCode, countryNames);
  return `${country} · ${name}`;
}

export function countryFlag(code: string): HTMLImageElement {
  const flag = document.createElement("img");
  flag.className = "country-flag";
  flag.alt = "";
  flag.setAttribute("aria-hidden", "true");
  flag.width = 24;
  flag.height = 18;
  flag.decoding = "async";
  flag.src = extensionApi.runtime.getURL(countryFlagPath(code));
  flag.addEventListener(
    "error",
    () => {
      flag.src = extensionApi.runtime.getURL("flags/unknown.svg");
    },
    { once: true },
  );
  return flag;
}
