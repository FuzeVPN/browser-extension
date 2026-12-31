// SPDX-License-Identifier: MPL-2.0

import { readFileSync, readdirSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const directory = new URL("../../src/ui/popup/", import.meta.url);

/** The declarations of every module of the popup. */
export const popupStatements: ts.Statement[] = [];
/** Every function declared by the popup, whichever of its modules holds it. */
const functions = new Map<string, string>();
for (const file of readdirSync(directory).filter((name) => name.endsWith(".ts"))) {
  const ast = ts.createSourceFile(
    file,
    readFileSync(new URL(file, directory), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  popupStatements.push(...ast.statements);
  for (const node of ast.statements) {
    if (!ts.isFunctionDeclaration(node) || !node.name) continue;
    const name = node.name.text;
    if (functions.has(name)) throw new Error(`ambiguous_popup_function ${name}`);
    functions.set(name, node.getText(ast).replace(/^export /, ""));
  }
}

const compiled = new Map<string, string>();

/**
 * Runs the functions of the popup in `context`. What the context already holds stands in
 * for the production function of the same name, unless `real` names it.
 */
export function runPopup(context: object, real: Iterable<string> = []): void {
  const wanted = new Set(real);
  for (const name of wanted)
    if (!functions.has(name)) throw new Error(`missing_popup_function ${name}`);
  const names = [...functions.keys()].filter((name) => wanted.has(name) || !(name in context));
  const key = names.join();
  let script = compiled.get(key);
  script ??= ts.transpileModule(names.map((name) => functions.get(name)).join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  compiled.set(key, script);
  runInNewContext(script, context);
}
