// SPDX-License-Identifier: MPL-2.0

import type * as actions from "./controller/actions";
import type { ControllerTypes, PublicApi } from "./controller/context";
import type { ControllerDependencies } from "./controller/contracts";
import { AppController as ControllerInstance } from "./controller/state";

export type { ControllerDependencies } from "./controller/contracts";
export { mapError, failedCommand } from "./controller/support";

// OmitThisParameter erases generic arguments. Keep each mutation's inferred result.
interface Mutations {
  beforeStartupRepair<T>(mutation: () => Promise<T>): Promise<T>;
  withStateMutation<T>(mutation: () => T | Promise<T>): Promise<T>;
}
type Actions = Mutations & {
  [K in Exclude<keyof typeof actions, keyof Mutations>]: OmitThisParameter<(typeof actions)[K]>;
};
type PublicActions = Pick<Actions, keyof PublicApi>;
type InternalActions = Omit<Actions, keyof PublicApi>;

// state.ts installs the original functions directly on this prototype.
declare module "./controller/state" {
  interface AppController extends PublicActions, InternalActions {}
}
declare module "./controller/context" {
  interface ControllerTypes {
    instance: ControllerInstance;
  }
}

/** Only commands and queries are exposed to consumers of the controller. */
export type AppController = ControllerTypes["public"];

export const AppController: {
  new (dependencies: ControllerDependencies): AppController;
  readonly prototype: AppController;
} = ControllerInstance;
