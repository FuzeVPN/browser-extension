// SPDX-License-Identifier: MPL-2.0

import { readFileSync, readdirSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import ts from "typescript";

type Graph = Map<string, Set<string>>;

function checkAcyclic(edges: Graph): void {
  const visited = new Set<string>();
  const path: string[] = [];
  function visit(file: string): void {
    const start = path.indexOf(file);
    if (start >= 0) throw new Error([...path.slice(start), file].join(" -> "));
    if (visited.has(file)) return;
    path.push(file);
    for (const target of edges.get(file) ?? []) visit(target);
    path.pop();
    visited.add(file);
  }
  for (const file of edges.keys()) visit(file);
}

function sourceFiles(): Map<string, string> {
  const root = resolve(import.meta.dirname, "../../src");
  const files = new Map<string, string>();
  for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (file.endsWith(".ts"))
      files.set(file.replaceAll("\\", "/"), readFileSync(join(root, file), "utf8"));
  }
  return files;
}

const sources = sourceFiles();
const directory = "core/background/controller/";

function importsFor(platform: string): Graph {
  const graph: Graph = new Map();
  for (const [file, text] of sources) {
    const edges = new Set<string>();
    for (const { fileName } of ts.preProcessFile(text, true, true).importedFiles) {
      if (!fileName.startsWith(".") && !fileName.startsWith("@platform/")) continue;
      if (fileName.endsWith(".json")) continue;
      const base = fileName.startsWith("@platform/")
        ? fileName.replace("@platform/", "platform/" + platform + "/")
        : posix.join(posix.dirname(file), fileName);
      const target = [base, base + ".ts", base + "/index.ts"].find((name) => sources.has(name));
      if (!target) throw new Error(file + " -> " + fileName);
      edges.add(target);
    }
    graph.set(file, edges);
  }
  return graph;
}

// Count the methods a domain requests, even when it only passes them to a callback.
// Constructor subscriptions and helpers are part of the graph too.
function controllerGraph(): Graph {
  const owners = new Map<string, string>();
  const requests: Graph = new Map();
  for (const [file, text] of sources) {
    if (!file.startsWith(directory)) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const names = new Set<string>();
    function visit(node: ts.Node): void {
      if (ts.isTypeReferenceNode(node) && node.typeName.getText() === "Scope") {
        const members = node.typeArguments?.[0];
        if (!members) throw new Error("Missing controller scope in " + file);
        for (const member of ts.isUnionTypeNode(members) ? members.types : [members]) {
          if (member.kind === ts.SyntaxKind.NeverKeyword) continue;
          if (!ts.isLiteralTypeNode(member) || !ts.isStringLiteral(member.literal))
            throw new Error("Expected explicit controller members in " + file);
          names.add(member.literal.text);
        }
      }
      if (ts.isPropertyAccessExpression(node) && node.expression.kind === ts.SyntaxKind.ThisKeyword)
        names.add(node.name.text);
      ts.forEachChild(node, visit);
    }
    for (const node of source.statements) {
      if (
        ts.isFunctionDeclaration(node) &&
        node.name &&
        node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
      )
        owners.set(node.name.text, file);
      if (ts.isClassDeclaration(node) && node.name?.text === "AppController") {
        for (const method of node.members)
          if (ts.isMethodDeclaration(method)) owners.set(method.name.getText(), file);
      }
    }
    visit(source);
    requests.set(file, names);
  }
  const graph: Graph = new Map();
  for (const [file, methods] of requests) {
    const targets = new Set<string>();
    for (const method of methods) {
      const target = owners.get(method);
      if (target && target !== file) targets.add(target);
    }
    graph.set(file, targets);
  }
  return graph;
}

describe("module dependencies", () => {
  it.each(["chromium", "firefox"])("keeps %s imports acyclic, including types", (platform) => {
    const graph = importsFor(platform);
    expect(graph.has(directory + "actions.ts")).toBe(true);
    checkAcyclic(graph);
  });

  // The pages load the bridge: through that import, they also loaded the public suffix list.
  it("keeps the Firefox proxy controller out of the bridge", () => {
    const imports = importsFor("firefox").get("platform/firefox/bridge.ts");
    expect(imports).toContain("platform/contracts/extension-api.ts");
    expect(imports).not.toContain("platform/firefox/proxy-controller.ts");
  });

  it("keeps the dependencies between controller domains acyclic", () => {
    const graph = controllerGraph();
    expect(graph.get(directory + "exclusions.ts")).toContain(directory + "operations.ts");
    expect(graph.get(directory + "state.ts")).toContain(directory + "retry.ts");
    checkAcyclic(graph);
  });

  it("limits the number of direct dependencies of controller domains", () => {
    const graph = controllerGraph();
    let total = 0;
    for (const [file, targets] of graph) {
      expect(targets.size, file + " -> " + [...targets].join(", ")).toBeLessThanOrEqual(15);
      total += targets.size;
    }
    expect(total).toBeLessThanOrEqual(382);
  });
});
