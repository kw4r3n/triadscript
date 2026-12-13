// Local TS dependency graph collection, diagnostic partitioning, and shared E4009/isolate/test-partition helpers.
import { readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  TYPE_ONLY_NODE_KINDS,
  getStaticStringLiteral,
  rangeOfNode,
  unwrapParens,
} from "./ast-utils.ts";
import type { Diagnostic } from "./diagnostics.ts";
import { collectModuleSpecifiers } from "./emit-managed.ts";
import {
  isExistingRegularFile,
  isTriadTsFile,
  resolveLocalSpecifierWith,
} from "./specifier-utils.ts";
import type { StrictCheckResult } from "./strict-context.ts";
import { hasAnyPtrOrCHandleStrictType } from "./strict-types.ts";
import {
  REL_IMPORT_RE,
  SyntaxKind,
  parseBarePackageSpecifier,
  resolveExternalPackageEntry,
  safeRealpath,
  tsFileContainsStrictOrRtDirective,
  type Node,
  type SourceFile,
  type TsHostSession,
  type TsProjectHost,
  type ts,
} from "./ts-host.ts";
import { getTypeAnalyzer } from "./type-analysis.ts";

export function resolveLocalSpecifier(
  spec: string,
  fromFile: string,
  session?: TsHostSession,
): { readonly kind: "local-ts" | "local-other"; readonly path: string } | undefined {
  return resolveLocalSpecifierWith(spec, fromFile, {
    hasFile: (p) => (session?.hasOverlay(p) ? true : isExistingRegularFile(p)),
    realpath: safeRealpath,
  });
}

// shortcut: only track direct `t.ffi` / `t["ffi"]` / flat `{ ffi }` binding or assignment on `Test` (no computed keys or nested/array destructuring per non-sandbox boundary)
function findTestFfiCalls(host: TsProjectHost, sf: SourceFile): Node[] {
  const cands: { readonly node: Node; readonly container: Node }[] = [];
  const staticKey = (n: ts.PropertyName): string | undefined =>
    n.kind === SyntaxKind.Identifier
      ? (n as ts.Identifier).text
      : n.kind === SyntaxKind.StringLiteral || n.kind === SyntaxKind.NoSubstitutionTemplateLiteral
        ? (n as ts.StringLiteral).text
        : undefined;
  const callOrSelf = (n: Node): Node =>
    n.parent?.kind === SyntaxKind.CallExpression &&
    (n.parent as ts.CallExpression).expression === n
      ? n.parent
      : n;
  const walk = (n: Node): void => {
    if (TYPE_ONLY_NODE_KINDS.has(n.kind)) return;
    if (n.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = n as ts.PropertyAccessExpression;
      if (pa.name.text === "ffi") cands.push({ node: callOrSelf(pa), container: unwrapParens(pa.expression) });
    } else if (n.kind === SyntaxKind.ElementAccessExpression) {
      const ea = n as ts.ElementAccessExpression;
      if (getStaticStringLiteral(ea.argumentExpression) === "ffi") {
        cands.push({ node: callOrSelf(ea), container: unwrapParens(ea.expression) });
      }
    } else if (n.kind === SyntaxKind.ObjectBindingPattern) {
      const obp = n as ts.ObjectBindingPattern;
      const container =
        obp.parent?.kind === SyntaxKind.VariableDeclaration &&
        (obp.parent as ts.VariableDeclaration).initializer
          ? unwrapParens((obp.parent as ts.VariableDeclaration).initializer!)
          : obp;
      for (const el of obp.elements) {
        const key = el.propertyName
          ? staticKey(el.propertyName)
          : el.name?.kind === SyntaxKind.Identifier
            ? (el.name as ts.Identifier).text
            : undefined;
        if (key === "ffi") cands.push({ node: el, container });
      }
    } else if (n.kind === SyntaxKind.BinaryExpression) {
      const bin = n as ts.BinaryExpression;
      const lhs = bin.operatorToken.kind === SyntaxKind.EqualsToken ? unwrapParens(bin.left) : undefined;
      if (lhs?.kind === SyntaxKind.ObjectLiteralExpression) {
        const rhs = unwrapParens(bin.right);
        for (const prop of (lhs as ts.ObjectLiteralExpression).properties) {
          if (
            (prop.kind === SyntaxKind.ShorthandPropertyAssignment ||
              prop.kind === SyntaxKind.PropertyAssignment) &&
            staticKey((prop as ts.ShorthandPropertyAssignment | ts.PropertyAssignment).name) ===
              "ffi"
          ) {
            cands.push({ node: prop, container: rhs });
          }
        }
      }
    }
    n.forEachChild(walk);
  };
  walk(sf);
  if (cands.length === 0) return [];
  const ta = getTypeAnalyzer(host);
  const { types } = host.batchGetTypes(cands.map((c) => c.container));
  return cands.filter((_, i) => types[i] !== undefined && ta.isTriadTestType(types[i]!)).map((c) => c.node);
}

const MAX_REL_SPEC_CACHE = 4096;
const localRelSpecCache = new Map<
  string,
  { readonly mtimeMs: number; readonly size: number; readonly specs: readonly string[] }
>();

function extractRelSpecifiers(text: string): string[] {
  const specs: string[] = [];
  REL_IMPORT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = REL_IMPORT_RE.exec(text)) !== null) {
    const spec = m[1] ?? m[2];
    if (spec) specs.push(spec);
  }
  return specs;
}

function readCachedLocalRelSpecifiers(
  absTsPath: string,
  readOverlay?: (absPath: string) => string | undefined,
): readonly string[] {
  const real = safeRealpath(absTsPath);
  const overlayText = readOverlay?.(real) ?? readOverlay?.(absTsPath);
  if (overlayText !== undefined) {
    return extractRelSpecifiers(overlayText);
  }
  let st: import("node:fs").Stats;
  try {
    st = statSync(real);
  } catch {
    return [];
  }
  if (!st.isFile()) return [];
  const cached = localRelSpecCache.get(real);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.specs;
  }
  let text: string;
  try {
    text = readFileSync(real, "utf8");
  } catch {
    return [];
  }
  const specs = extractRelSpecifiers(text);
  if (localRelSpecCache.size >= MAX_REL_SPEC_CACHE) {
    const oldest = localRelSpecCache.keys().next().value;
    if (oldest !== undefined) localRelSpecCache.delete(oldest);
  }
  localRelSpecCache.set(real, { mtimeMs: st.mtimeMs, size: st.size, specs });
  return specs;
}

function externalEntryNeedsTuInclusion(resolvedPath: string, session?: TsHostSession): boolean {
  if (!isTriadTsFile(resolvedPath)) return false;
  const readOv = session ? (p: string) => session.readOverlay(p) : undefined;
  if (tsFileContainsStrictOrRtDirective(resolvedPath, readOv)) return true;
  const realRoot = safeRealpath(resolvedPath);
  const seen = new Set<string>([realRoot]);
  const queue: string[] = [realRoot];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    for (const relSpec of readCachedLocalRelSpecifiers(cur, readOv)) {
      const local = resolveLocalSpecifier(relSpec, cur, session);
      if (local?.kind !== "local-ts") continue;
      if (seen.has(local.path)) continue;
      seen.add(local.path);
      if (tsFileContainsStrictOrRtDirective(local.path, readOv)) return true;
      queue.push(local.path);
    }
  }
  return false;
}

export function collectLocalTsGraphs(
  entryFiles: readonly string[],
  session: TsHostSession,
  tsconfigPath?: string,
): {
  readonly unionFiles: string[];
  readonly entryGraphs: string[][];
  readonly externalFiles: ReadonlySet<string>;
} {
  if (entryFiles.length === 0) {
    return { unionFiles: [], entryGraphs: [], externalFiles: new Set<string>() };
  }
  const absEntries = entryFiles.map((f) => resolve(f));
  const visitedReal = new Set<string>();
  const externalReals = new Set<string>();
  const extNeedsTuCache = new Map<string, boolean>();
  const depsByReal = new Map<string, string[]>();
  const unionFiles: string[] = [];
  let frontier: string[] = [];

  for (const absEntry of absEntries) {
    const realEntry = safeRealpath(absEntry);
    if (visitedReal.has(realEntry)) continue;
    visitedReal.add(realEntry);
    unionFiles.push(absEntry);
    frontier.push(absEntry);
  }

  const addDep = (
    spec: string,
    fromFile: string,
    deps: string[],
    nextFrontier: string[],
  ): void => {
    const fromIsExternal = externalReals.has(safeRealpath(fromFile));
    const local = resolveLocalSpecifier(spec, fromFile, session);
    if (local) {
      if (local.kind !== "local-ts") return;
      deps.push(local.path);
      if (fromIsExternal) {
        externalReals.add(safeRealpath(local.path));
      }
      if (visitedReal.has(local.path)) return;
      visitedReal.add(local.path);
      unionFiles.push(local.path);
      nextFrontier.push(local.path);
      return;
    }
    if (spec.startsWith("c:") || spec.startsWith("node:")) return;
    const parsedBare = parseBarePackageSpecifier(spec);
    if (!parsedBare || parsedBare.pkgName === "@kw4r3n/triad-core") return;
    const extResolved = resolveExternalPackageEntry(spec, dirname(resolve(fromFile)), "runtime");
    if (!extResolved || !isTriadTsFile(extResolved)) return;
    let needsTu = extNeedsTuCache.get(extResolved);
    if (needsTu === undefined) {
      needsTu = externalEntryNeedsTuInclusion(extResolved, session);
      extNeedsTuCache.set(extResolved, needsTu);
    }
    if (!needsTu) return;
    deps.push(extResolved);
    externalReals.add(safeRealpath(extResolved));
    if (visitedReal.has(extResolved)) return;
    visitedReal.add(extResolved);
    unionFiles.push(extResolved);
    nextFrontier.push(extResolved);
  };

  while (frontier.length > 0) {
    const opened = session.openForFiles(frontier, tsconfigPath);
    const nextFrontier: string[] = [];
    for (const file of frontier) {
      const realFile = safeRealpath(file);
      const deps: string[] = [];
      depsByReal.set(realFile, deps);
      const host = opened.hostsByFile.get(file);
      const sf = host?.getSourceFile(file);
      if (!sf) continue;
      for (const lit of collectModuleSpecifiers(sf)) {
        addDep(lit.text, file, deps, nextFrontier);
      }
      // Also discover static dynamic `import("./local.ts")` or external package calls.
      const scanDyn = (n: Node): void => {
        if (
          n.kind === SyntaxKind.CallExpression &&
          (n as ts.CallExpression).expression.kind === SyntaxKind.ImportKeyword &&
          (n as ts.CallExpression).arguments[0]?.kind === SyntaxKind.StringLiteral
        ) {
          const lit = (n as ts.CallExpression).arguments[0] as ts.StringLiteral;
          addDep(lit.text, file, deps, nextFrontier);
        }
        n.forEachChild(scanDyn);
      };
      scanDyn(sf);
    }
    frontier = nextFrontier;
  }

  if (absEntries.length === 1) {
    return { unionFiles, entryGraphs: [unionFiles], externalFiles: externalReals };
  }

  const entryGraphs: string[][] = absEntries.map((absEntry) => {
    const seen = new Set<string>([safeRealpath(absEntry)]);
    const ordered: string[] = [absEntry];
    let qIdx = 0;
    while (qIdx < ordered.length) {
      const cur = ordered[qIdx++]!;
      const deps = depsByReal.get(safeRealpath(cur));
      if (!deps) continue;
      for (const dep of deps) {
        if (seen.has(dep)) continue;
        seen.add(dep);
        ordered.push(dep);
      }
    }
    return ordered;
  });

  return { unionFiles, entryGraphs, externalFiles: externalReals };
}

export function collectLocalTsGraph(
  entryFile: string,
  session: TsHostSession,
  tsconfigPath?: string,
): string[] {
  return collectLocalTsGraphs([entryFile], session, tsconfigPath).unionFiles;
}

export function partitionDiagnosticsByEntry(
  allDiagnostics: readonly Diagnostic[],
  unionFiles: readonly string[],
  entryGraphs: readonly (readonly string[])[],
): Diagnostic[][] {
  if (allDiagnostics.length === 0) return entryGraphs.map(() => []);
  if (entryGraphs.length === 1) return [[...allDiagnostics]];
  const unionRealSet = new Set(unionFiles.map((f) => safeRealpath(f)));
  const diagReals = allDiagnostics.map((d) => safeRealpath(d.file));
  return entryGraphs.map((graph) => {
    const graphReal = new Set(graph.map((f) => safeRealpath(f)));
    const out: Diagnostic[] = [];
    for (let i = 0; i < allDiagnostics.length; i++) {
      const dr = diagReals[i]!;
      if (graphReal.has(dr) || !unionRealSet.has(dr)) {
        out.push(allDiagnostics[i]!);
      }
    }
    return out;
  });
}

export function collectE4009Diagnostics(
  graphFiles: readonly string[],
  hostsByFile: ReadonlyMap<string, TsProjectHost>,
  strictByFile: ReadonlyMap<string, StrictCheckResult>,
  reasonLabel: string,
): Diagnostic[] {
  const e4009: Diagnostic[] = [];
  for (const f of graphFiles) {
    const absF = resolve(f);
    const host = hostsByFile.get(absF);
    const sf = host?.getSourceFile(absF);
    const strict = strictByFile.get(absF);
    if (!host || !sf || !strict) continue;
    const file = safeRealpath(sf.fileName);
    for (const stmt of sf.statements) {
      if (stmt.kind === SyntaxKind.ImportDeclaration) {
        const ms = (stmt as ts.ImportDeclaration).moduleSpecifier;
        if (ms.kind === SyntaxKind.StringLiteral && (ms as ts.StringLiteral).text.startsWith("c:")) {
          e4009.push({
            code: "E4009",
            severity: "error",
            message: `C FFI import '${(ms as ts.StringLiteral).text}' requires '--backend=c' (cannot run on '${reasonLabel}')`,
            file,
            range: rangeOfNode(sf, stmt),
            data: { target: reasonLabel, feature: "c-import" },
          });
        }
      }
    }
    for (const op of strict.unsafeOps) {
      e4009.push({
        code: "E4009",
        severity: "error",
        message: `C-only unsafe operation requires '--backend=c' (cannot run on '${reasonLabel}')`,
        file,
        range: rangeOfNode(sf, op.node),
        data: { target: reasonLabel, feature: "unsafe" },
      });
    }
    for (const body of strict.checkedBodies) {
      if (
        body.unsafe ||
        body.params.some((p) => hasAnyPtrOrCHandleStrictType(p.type)) ||
        hasAnyPtrOrCHandleStrictType(body.ret)
      ) {
        e4009.push({
          code: "E4009",
          severity: "error",
          message: `Function '${body.fnName}' uses C-only unsafe/FFI features and requires '--backend=c' (cannot run on '${reasonLabel}')`,
          file,
          range: rangeOfNode(sf, body.fnDecl),
          data: { target: reasonLabel, feature: "unsafe-fn", fn: body.fnName },
        });
      }
    }
    for (const ffiCall of findTestFfiCalls(host, sf)) {
      e4009.push({
        code: "E4009",
        severity: "error",
        message: `'t.ffi()' requires '--backend=c' (cannot run on '${reasonLabel}')`,
        file,
        range: rangeOfNode(sf, ffiCall),
        data: { target: reasonLabel, feature: "t.ffi" },
      });
    }
  }
  return e4009;
}

export function collectIsolateEntryNamesByFile(
  graphFiles: readonly string[],
  strictByFile: ReadonlyMap<string, StrictCheckResult>,
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const f of graphFiles) {
    const strict = strictByFile.get(resolve(f));
    if (!strict) continue;
    for (const fnDecl of strict.isolateEntries) {
      if (!fnDecl.name) continue;
      const declFile = safeRealpath(fnDecl.getSourceFile().fileName);
      let set = out.get(declFile);
      if (!set) {
        set = new Set<string>();
        out.set(declFile, set);
      }
      set.add(fnDecl.name.text);
    }
  }
  return out;
}

/** Deduplicates test execution files across multi-entry test/mutation runs when `all` is enabled. */
export function computeAllowedTestFiles(params: {
  readonly multiEntry: boolean;
  readonly all: boolean;
  readonly entryGraph: readonly string[];
  readonly absEntry: string;
  readonly realEntry: string;
  readonly seenRealFiles: Set<string>;
  readonly formatFile: (absPath: string, realPath: string) => string;
}): readonly string[] | undefined {
  if (!params.multiEntry) return undefined;
  if (!params.all) {
    return [params.formatFile(params.absEntry, params.realEntry)];
  }
  const allowed: string[] = [];
  for (const f of params.entryGraph) {
    const rf = safeRealpath(f);
    if (params.seenRealFiles.has(rf)) continue;
    params.seenRealFiles.add(rf);
    allowed.push(params.formatFile(f, rf));
  }
  return allowed;
}
