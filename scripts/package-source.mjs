// SPDX-License-Identifier: MPL-2.0

import { packageRelease } from "./package.mjs";

const [sources] = await packageRelease([], true);
process.stdout.write(`${JSON.stringify(sources)}\n`);
