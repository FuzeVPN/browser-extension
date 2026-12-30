// SPDX-License-Identifier: MPL-2.0

import type { AdBlockingChange, ProxySession } from "../../api/types";
import type { ProxyErrorProvenance } from "../../../platform/contracts/extension-api";
import type { CommandResult } from "../../shared/messages";
import type { SecurityStatus } from "../../shared/security";
import type { SiteExclusion } from "../../shared/site-exclusions";
import type { AppSnapshot } from "../../shared/state";
import type { ProxyControlLevel } from "../proxy-controller";
import type { ConnectionRecorder } from "./contracts";

// Keep method signatures here so subclasses can override the public commands.
export interface PublicApi {
  updateSiteExclusions(
    expectedRevision: number,
    enabled: boolean,
    entries: SiteExclusion[],
    expectedUserId?: string | null,
  ): Promise<void>;
  retrySiteExclusions(expectedUserId?: string | null): Promise<void>;
  initialize(observer?: ConnectionRecorder): Promise<void>;
  ready(options?: { retryProfile: boolean }): Promise<void>;
  isSessionInUse(): boolean;
  relieveSilentAlarms(): Promise<void>;
  noteRequest(): boolean;
  startupConnectionSettled(): Promise<void>;
  getSnapshot(): AppSnapshot;
  hasRestoredAccount(): boolean;
  isSignedOut(): boolean;
  isSessionCurrentForProxyAuth(session: ProxySession): boolean;
  getActiveSession(): Promise<ProxySession | null>;
  login(email: string, password: string): Promise<CommandResult>;
  webLogin(disconnectFirst: boolean, locale?: string): Promise<CommandResult>;
  cancelWebLogin(): CommandResult;
  connect(locationId: string | null, observer?: ConnectionRecorder): Promise<CommandResult>;
  selectLocation(
    locationId: string,
    observer?: ConnectionRecorder,
    automatic?: boolean,
  ): Promise<CommandResult>;
  changeLocation(
    locationId: string,
    observer?: ConnectionRecorder,
    automaticSelection?: boolean,
  ): Promise<CommandResult>;
  disconnect(): Promise<CommandResult>;
  logout(): Promise<CommandResult>;
  updateSecurityPreferences(
    killSwitchEnabled: boolean,
    webRtcProtectionEnabled: boolean,
    observer?: ConnectionRecorder,
    revision?: number,
  ): Promise<CommandResult>;
  retryConnection(automatic?: boolean, observer?: ConnectionRecorder): Promise<CommandResult>;
  handlePrivacyChange(): Promise<void>;
  resendVerification(): Promise<CommandResult>;
  refreshAccount(): Promise<CommandResult>;
  refreshLocations(): Promise<CommandResult>;
  refreshDevices(): Promise<CommandResult>;
  refreshAdBlocking(): Promise<CommandResult>;
  setAdBlocking(change: AdBlockingChange): Promise<CommandResult>;
  deleteDevice(deviceId: string, observer?: ConnectionRecorder): Promise<CommandResult>;
  resetDeviceIdentity(): Promise<CommandResult>;
  handleAlarm(name: string, observer?: ConnectionRecorder): Promise<void>;
  handleProxyControlLost(level: ProxyControlLevel): Promise<void>;
  handleProxyError(
    error: string,
    _fatal: boolean,
    provenance?: ProxyErrorProvenance,
  ): Promise<void>;
  handleProxyPermissionsChanged(observer?: ConnectionRecorder): Promise<void>;
  handleProxyAuthenticationFailure(session: ProxySession): Promise<void>;
  getDiagnosticAccount(): {
    ownerId: string;
    token: string;
    expiresAt: number;
    generation: number;
  } | null;
  getDiagnosticReadState(): {
    snapshot: AppSnapshot;
    safety: SecurityStatus;
    reconnectAttempts: number;
    proxyCreationUncertain: boolean;
    proxyCleanupUncertain: boolean;
  };
  verifyDiagnosticProxy(): Promise<boolean | null>;
}

// The composition root supplies the instance type. Domains can refer to its
// members without importing either the state implementation or the registry.
export interface ControllerTypes {
  public: PublicApi;
}
export type Controller = ControllerTypes["instance"];

/** A module can only see the state, operations and services it names. */
export type Scope<
  Members extends Exclude<keyof Controller, "dependencies">,
  Services extends keyof Controller["dependencies"] = never,
> = Pick<Controller, Members> &
  ([Services] extends [never]
    ? unknown
    : { readonly dependencies: Pick<Controller["dependencies"], Services> });
