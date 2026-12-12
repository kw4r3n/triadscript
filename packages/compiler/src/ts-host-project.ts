// Per-project cached TsProjectHost builder and public host/session interfaces (`import type`-only on typescript/unstable).
import { resolve } from "node:path";
import type * as ast from "typescript/unstable/ast";
import type { Node, SourceFile } from "typescript/unstable/ast";
import type {
  Checker,
  InterfaceType,
  NodeBuilderFlags as NodeBuilderFlagsEnum,
  ObjectFlags as ObjectFlagsEnum,
  Program,
  Project,
  Signature,
  SymbolFlags as SymbolFlagsEnum,
  Symbol as TsSymbol,
  TupleType,
  Type,
  TypeFlags as TypeFlagsEnum,
  TypeReference,
} from "typescript/unstable/sync";
import { safeRealpath } from "./build-cache.ts";
import type { Diagnostic } from "./diagnostics.ts";
import { checkIsTriadCorePath } from "./pkg-resolve.ts";

export interface TsDiag {
  readonly pos: number;
  readonly end: number;
  readonly code: number;
  readonly text: string;
}

export interface HostTimings {
  readonly startupMs: number;
  readonly snapshotMs: number;
}

/** Thin tsgo project adapter shared across managed overlay, query, emit, and strict/rt frontends. */
export interface TsProjectHost {
  readonly timings: HostTimings;
  readonly checker: Checker;
  readonly emitter: Project["emitter"];
  getSourceFile(filePath: string): SourceFile | undefined;
  getAmbientCDeclFiles(): readonly SourceFile[];
  getSyntacticDiagnostics(filePath: string): readonly TsDiag[];
  getSemanticDiagnostics(filePath: string): {
    readonly diags: readonly TsDiag[];
    readonly elapsedMs: number;
  };
  batchGetTypes(nodes: readonly Node[]): {
    readonly types: readonly (Type | undefined)[];
    readonly elapsedMs: number;
  };
  batchGetSymbols(nodes: readonly Node[]): {
    readonly symbols: readonly (TsSymbol | undefined)[];
    readonly elapsedMs: number;
  };
  isFromDefaultLibrary(
    nodeHandle: { path: TsSymbol["declarations"][number]["path"] } | undefined,
  ): boolean;
  isPureDefaultLibrarySymbol(sym: TsSymbol | undefined): boolean;
  hasDefaultLibraryDeclaration(sym: TsSymbol | undefined): boolean;
  isTriadCorePath(filePath: string): boolean;
  getHostCapsType(): Type | undefined;
  isErrorType(t: Type): boolean;
  isAnyType(t: Type): boolean;
  isUnknownType(t: Type): boolean;
  isEvolvingArrayType(t: Type): boolean;
  getTupleTarget(type: Type): TupleType | undefined;
  getSymbolAtLocation(node: Node): TsSymbol | undefined;
  getShorthandValueSymbol(node: Node): TsSymbol | undefined;
  getDeclaredSymbolType(sym: TsSymbol): Type | undefined;
  getDeclaredTypeOfNode(node: Node): Type | undefined;
  getTypeAtLocation(node: Node): Type | undefined;
  getTypeFromTypeNode(node: ast.TypeNode): Type | undefined;
  getNonNullableType(type: Type): Type;
  getTypesOf(type: Type): readonly Type[];
  getTypeArguments(type: TypeReference): readonly (Type | undefined)[];
  isAssignableTo(source: Type, target: Type): boolean;
  resolveAliased(sym: TsSymbol): TsSymbol;
  getPropertyOfType(type: Type, name: string): TsSymbol | undefined;
  typeToString(type: Type, enclosingDecl?: Node): string;
  makeCachedTypePredicate(
    evalRoot: (root: Type, seen: Set<number>, cache: Map<number, boolean>) => boolean,
  ): (type: Type) => boolean;
  close(): void;
}

export interface OpenedProjectFiles {
  readonly hostsByFile: ReadonlyMap<string, TsProjectHost>;
  readonly configDiagnostics: readonly Diagnostic[];
  readonly configDiagnosticsByFile: ReadonlyMap<string, readonly Diagnostic[]>;
}

export interface TsHostSession {
  openForFiles(filePaths: readonly string[], explicitTsconfig?: string): OpenedProjectFiles;
  invalidateFiles(filePaths: readonly string[]): void;
  setOverlays(overlays: ReadonlyMap<string, string>): void;
  clearOverlays(paths?: Iterable<string>): void;
  hasOverlay(filePath: string): boolean;
  readOverlay(filePath: string): string | undefined;
  getLoadedFiles(forFiles?: readonly string[]): readonly string[];
  close(): void;
}

export interface TsProjectRuntime {
  readonly NodeBuilderFlags: typeof NodeBuilderFlagsEnum;
  readonly ObjectFlags: typeof ObjectFlagsEnum;
  readonly SignatureKind: { readonly Call: number; readonly Construct: number };
  readonly SymbolFlags: typeof SymbolFlagsEnum;
  readonly TypeFlags: typeof TypeFlagsEnum;
  readonly isErrorType: (t: Type) => boolean;
}

export function buildProjectHost(
  project: Project,
  timingsRef: { current: HostTimings },
  onClose: () => void,
  tsRuntime: TsProjectRuntime,
  isActive: () => boolean = () => true,
  corePathCache = new Map<string, boolean>(),
  resolveRealpath: (p: string) => string = safeRealpath,
): TsProjectHost {
  const {
    NodeBuilderFlags,
    ObjectFlags,
    SignatureKind,
    SymbolFlags,
    TypeFlags,
    isErrorType,
  } = tsRuntime;
  const MAYBE_NULLABLE_MASK =
    TypeFlags.Nullable |
    TypeFlags.UnionOrIntersection |
    TypeFlags.Instantiable |
    TypeFlags.Unknown |
    TypeFlags.Void;

  const program: Program = project.program;
  const rawChecker: Checker = project.checker;
  const emitter = project.emitter;

  const assertActive = (): void => {
    if (!isActive()) {
      throw new Error("ts-host: TsProjectHost has been invalidated by a snapshot update or session close");
    }
  };

  const typeAtLocCache = new Map<Node, Type | undefined>();
  const symAtLocCache = new Map<Node, TsSymbol | undefined>();
  const typeFromNodeCache = new Map<ast.TypeNode, Type | undefined>();
  const nonNullableCache = new Map<number, Type>();
  const typesOfCache = new Map<number, readonly Type[]>();
  const EMPTY_TYPES: readonly Type[] = [];
  const propOfTypeCache = new Map<number, Map<string, TsSymbol | undefined>>();
  const aliasedSymCache = new Map<number, TsSymbol>();
  const symTypeCache = new Map<number, Type | undefined>();
  const typeArgsCache = new Map<number, readonly (Type | undefined)[]>();
  const callSigsCache = new Map<number, readonly Signature[]>();
  const constructSigsCache = new Map<number, readonly Signature[]>();
  const isTupleTypeCache = new Map<number, boolean>();
  const isArrayTypeCache = new Map<number, boolean>();
  const propsOfTypeCache = new Map<number, readonly TsSymbol[]>();
  const indexInfosCache = new Map<number, ReturnType<Checker["getIndexInfosOfType"]>>();
  const resolvedSigCache = new Map<Node, Signature | undefined>();
  const baseTypesCache = new Map<number, ReturnType<Checker["getBaseTypes"]>>();
  const sigReturnCache = new WeakMap<Signature, ReturnType<Checker["getReturnTypeOfSignature"]>>();
  const sigParamCache = new WeakMap<Signature, Map<number, ReturnType<Checker["getParameterType"]>>>();
  const isAssignableCache = new Map<number, Map<number, boolean>>();
  let ambientCDeclFilesCache: readonly SourceFile[] | undefined;
  let hostCapsTypeCached = false;
  let hostCapsTypeValue: Type | undefined;

  const checker: Checker = Object.assign(Object.create(rawChecker) as Checker, {
    getSignaturesOfType(type: Type, kind: number): readonly Signature[] {
      const map =
        kind === SignatureKind.Call
          ? callSigsCache
          : kind === SignatureKind.Construct
            ? constructSigsCache
            : undefined;
      if (!map) return rawChecker.getSignaturesOfType(type, kind);
      let res = map.get(type.id);
      if (res === undefined) {
        res = rawChecker.getSignaturesOfType(type, kind);
        map.set(type.id, res);
      }
      return res;
    },
    isTupleType(type: Type): boolean {
      let res = isTupleTypeCache.get(type.id);
      if (res === undefined) {
        res = rawChecker.isTupleType(type);
        isTupleTypeCache.set(type.id, res);
      }
      return res;
    },
    isArrayType(type: Type): boolean {
      if (!type.isTypeReference()) return false;
      let res = isArrayTypeCache.get(type.id);
      if (res === undefined) {
        res = rawChecker.isArrayType(type);
        isArrayTypeCache.set(type.id, res);
      }
      return res;
    },
    getPropertiesOfType(type: Type): readonly TsSymbol[] {
      let res = propsOfTypeCache.get(type.id);
      if (res === undefined) {
        res = rawChecker.getPropertiesOfType(type);
        propsOfTypeCache.set(type.id, res);
      }
      return res;
    },
    getIndexInfosOfType(type: Type): ReturnType<Checker["getIndexInfosOfType"]> {
      let res = indexInfosCache.get(type.id);
      if (res === undefined) {
        res = rawChecker.getIndexInfosOfType(type);
        indexInfosCache.set(type.id, res);
      }
      return res;
    },
    getResolvedSignature(node: Node): Signature | undefined {
      if (resolvedSigCache.has(node)) return resolvedSigCache.get(node);
      const res = rawChecker.getResolvedSignature(node);
      resolvedSigCache.set(node, res);
      return res;
    },
    getPropertyOfType(type: Type, name: string): TsSymbol | undefined {
      let byName = propOfTypeCache.get(type.id);
      if (byName && byName.has(name)) return byName.get(name);
      const sym = rawChecker.getPropertyOfType(type, name);
      if (!byName) {
        byName = new Map<string, TsSymbol | undefined>();
        propOfTypeCache.set(type.id, byName);
      }
      byName.set(name, sym);
      return sym;
    },
    getBaseTypes(type: InterfaceType): ReturnType<Checker["getBaseTypes"]> {
      let res = baseTypesCache.get(type.id);
      if (res === undefined) {
        res = rawChecker.getBaseTypes(type);
        baseTypesCache.set(type.id, res);
      }
      return res;
    },
    getReturnTypeOfSignature(sig: Signature): ReturnType<Checker["getReturnTypeOfSignature"]> {
      let res = sigReturnCache.get(sig);
      if (res === undefined) {
        res = rawChecker.getReturnTypeOfSignature(sig);
        sigReturnCache.set(sig, res);
      }
      return res;
    },
    getParameterType(sig: Signature, index: number): ReturnType<Checker["getParameterType"]> {
      let byIdx = sigParamCache.get(sig);
      if (byIdx) {
        const hit = byIdx.get(index);
        if (hit !== undefined) return hit;
      }
      const res = rawChecker.getParameterType(sig, index);
      if (!byIdx) {
        byIdx = new Map<number, ReturnType<Checker["getParameterType"]>>();
        sigParamCache.set(sig, byIdx);
      }
      byIdx.set(index, res);
      return res;
    },
  });

  const resolveProgramFile = (filePath: string): string => {
    const real = resolveRealpath(filePath);
    if (program.getSourceFile(real)) return real;
    return resolve(filePath);
  };

  const isFromDefaultLibrary = (
    nodeHandle: { path: TsSymbol["declarations"][number]["path"] } | undefined,
  ): boolean => {
    assertActive();
    if (!nodeHandle) return false;
    return program.getSourceFileMetadataByPath(nodeHandle.path)?.isDefaultLibrary === true;
  };

  const isPureDefaultLibrarySymbol = (sym: TsSymbol | undefined): boolean => {
    assertActive();
    if (!sym || sym.declarations.length === 0) return false;
    return sym.declarations.every((d) => isFromDefaultLibrary(d));
  };

  const hasDefaultLibraryDeclaration = (sym: TsSymbol | undefined): boolean => {
    assertActive();
    if (!sym) return false;
    return sym.declarations.some((d) => isFromDefaultLibrary(d));
  };

  const isAnyType = (t: Type): boolean => (t.flags & TypeFlags.Any) !== 0 && !isErrorType(t);

  const isEvolvingArrayType = (t: Type): boolean =>
    t.isObjectType() && (t.objectFlags & ObjectFlags.EvolvingArray) !== 0;

  // shortcut: catch tsgo 7.0.2 empty-tuple TypeReference panic at IPC boundary; remove once upstream tsgo fixes newTypeResponse
  const isTsgoEmptyTuplePanic = (err: unknown): boolean =>
    err instanceof Error && err.message.includes("not *checker.TupleType");

  const getTupleTarget = (type: Type): TupleType | undefined => {
    if (type.isTupleType()) return type;
    if (type.isTypeReference()) {
      const target = type.getTarget();
      if (target.isTupleType()) return target;
    }
    return undefined;
  };

  const getDeclaredSymbolType = (sym: TsSymbol): Type | undefined => {
    assertActive();
    if (symTypeCache.has(sym.id)) return symTypeCache.get(sym.id);
    let res: Type | undefined;
    try {
      res = checker.getTypeOfSymbol(sym);
    } catch (err) {
      if (isTsgoEmptyTuplePanic(err)) res = undefined;
      else throw err;
    }
    symTypeCache.set(sym.id, res);
    return res;
  };

  const getNonNullableType = (t: Type): Type => {
    assertActive();
    if ((t.flags & MAYBE_NULLABLE_MASK) === 0) return t;
    const hit = nonNullableCache.get(t.id);
    if (hit !== undefined) return hit;
    const nn = checker.getNonNullableType(t) ?? t;
    nonNullableCache.set(t.id, nn);
    return nn;
  };

  const getTypesOf = (type: Type): readonly Type[] => {
    assertActive();
    if (!type.isUnionType() && !type.isIntersectionType()) return EMPTY_TYPES;
    let res = typesOfCache.get(type.id);
    if (res === undefined) {
      res = type.getTypes() ?? EMPTY_TYPES;
      typesOfCache.set(type.id, res);
    }
    return res;
  };

  const getPropertyOfType = (type: Type, name: string): TsSymbol | undefined => {
    assertActive();
    return checker.getPropertyOfType(getNonNullableType(type), name);
  };

  const getTypeArguments = (type: TypeReference): readonly (Type | undefined)[] => {
    assertActive();
    const hit = typeArgsCache.get(type.id);
    if (hit !== undefined) return hit;
    let res: readonly (Type | undefined)[];
    try {
      res = checker.getTypeArguments(type);
    } catch (err) {
      if (!isTsgoEmptyTuplePanic(err)) throw err;
      const tupleTarget = getTupleTarget(type);
      const flags = tupleTarget?.elementFlags;
      if (!flags) {
        res = [];
      } else {
        res = flags.map((_, i) => {
          const sym = getPropertyOfType(type, String(i));
          return sym ? getDeclaredSymbolType(sym) : undefined;
        });
      }
    }
    typeArgsCache.set(type.id, res);
    return res;
  };

  const fetchTypesResilient = (batch: readonly Node[]): (Type | undefined)[] => {
    if (batch.length === 0) return [];
    try {
      return [...checker.getTypeAtLocation(batch)];
    } catch (err) {
      if (!isTsgoEmptyTuplePanic(err)) throw err;
      if (batch.length === 1) return [undefined];
      const mid = batch.length >> 1;
      return [
        ...fetchTypesResilient(batch.slice(0, mid)),
        ...fetchTypesResilient(batch.slice(mid)),
      ];
    }
  };

  const getTypeAtLocation = (node: Node): Type | undefined => {
    assertActive();
    if (typeAtLocCache.has(node)) return typeAtLocCache.get(node);
    let res: Type | undefined;
    try {
      res = checker.getTypeAtLocation(node);
    } catch (err) {
      if (isTsgoEmptyTuplePanic(err)) res = undefined;
      else throw err;
    }
    typeAtLocCache.set(node, res);
    return res;
  };

  const getSymbolAtLocation = (node: Node): TsSymbol | undefined => {
    assertActive();
    if (symAtLocCache.has(node)) return symAtLocCache.get(node);
    const res = checker.getSymbolAtLocation(node);
    symAtLocCache.set(node, res);
    return res;
  };

  const getTypeFromTypeNode = (node: ast.TypeNode): Type | undefined => {
    assertActive();
    if (typeFromNodeCache.has(node)) return typeFromNodeCache.get(node);
    let res: Type | undefined;
    try {
      res = checker.getTypeFromTypeNode(node);
    } catch (err) {
      if (isTsgoEmptyTuplePanic(err)) res = undefined;
      else throw err;
    }
    typeFromNodeCache.set(node, res);
    return res;
  };

  const isAssignableTo = (source: Type, target: Type): boolean => {
    assertActive();
    let byTarget = isAssignableCache.get(source.id);
    if (byTarget !== undefined) {
      const hit = byTarget.get(target.id);
      if (hit !== undefined) return hit;
    }
    let res: boolean;
    try {
      res = checker.isTypeAssignableTo(source, target);
    } catch (err) {
      if (isTsgoEmptyTuplePanic(err)) res = false;
      else throw err;
    }
    if (byTarget === undefined) {
      byTarget = new Map<number, boolean>();
      isAssignableCache.set(source.id, byTarget);
    }
    byTarget.set(target.id, res);
    return res;
  };

  // Cycle-safe top-level type.id cache: recursive calls may read completed root entries,
  // but only the outermost root call writes to the cache so cycle back-edges never pollute it.
  const makeCachedTypePredicate = (
    evalRoot: (
      root: Type,
      seen: Set<number>,
      cache: Map<number, boolean>,
    ) => boolean,
  ): ((type: Type) => boolean) => {
    assertActive();
    const cache = new Map<number, boolean>();
    return (root: Type): boolean => {
      assertActive();
      const hit = cache.get(root.id);
      if (hit !== undefined) return hit;
      const res = evalRoot(root, new Set<number>(), cache);
      cache.set(root.id, res);
      return res;
    };
  };

  const resolveAliased = (sym: TsSymbol): TsSymbol => {
    assertActive();
    if ((sym.flags & SymbolFlags.Alias) === 0) return sym;
    const hit = aliasedSymCache.get(sym.id);
    if (hit !== undefined) return hit;
    const aliased = checker.getAliasedSymbol(sym);
    const resolved = checker.isUnknownSymbol(aliased) ? sym : aliased;
    aliasedSymCache.set(sym.id, resolved);
    return resolved;
  };

  return {
    get timings() {
      return timingsRef.current;
    },
    get checker() {
      assertActive();
      return checker;
    },
    get emitter() {
      assertActive();
      return emitter;
    },
    getSourceFile(filePath) {
      assertActive();
      return program.getSourceFile(resolveRealpath(filePath)) ?? program.getSourceFile(resolve(filePath));
    },
    getAmbientCDeclFiles() {
      assertActive();
      if (ambientCDeclFilesCache !== undefined) return ambientCDeclFilesCache;
      const out: SourceFile[] = [];
      for (const name of program.getSourceFileNames()) {
        if (!name.toLowerCase().endsWith(".c.d.ts")) continue;
        const sf = program.getSourceFile(name);
        if (sf) out.push(sf);
      }
      ambientCDeclFilesCache = out;
      return out;
    },
    getSyntacticDiagnostics(filePath) {
      assertActive();
      return program.getSyntacticDiagnostics(resolveProgramFile(filePath)).map((d) => ({
        pos: d.pos,
        end: d.end,
        code: d.code,
        text: d.text,
      }));
    },
    getSemanticDiagnostics(filePath) {
      assertActive();
      const s0 = performance.now();
      const raw = program.getSemanticDiagnostics(resolveProgramFile(filePath));
      const s1 = performance.now();
      return {
        diags: raw.map((d) => ({ pos: d.pos, end: d.end, code: d.code, text: d.text })),
        elapsedMs: s1 - s0,
      };
    },
    batchGetTypes(nodes) {
      assertActive();
      if (nodes.length === 0) return { types: [], elapsedMs: 0 };
      const missing: Node[] = [];
      const seenMissing = new Set<Node>();
      for (const n of nodes) {
        if (!typeAtLocCache.has(n) && !seenMissing.has(n)) {
          seenMissing.add(n);
          missing.push(n);
        }
      }
      let elapsedMs = 0;
      if (missing.length > 0) {
        const b0 = performance.now();
        const fetched = fetchTypesResilient(missing);
        elapsedMs = performance.now() - b0;
        for (let i = 0; i < missing.length; i++) {
          typeAtLocCache.set(missing[i]!, fetched[i]);
        }
      }
      return { types: nodes.map((n) => typeAtLocCache.get(n)), elapsedMs };
    },
    batchGetSymbols(nodes) {
      assertActive();
      if (nodes.length === 0) return { symbols: [], elapsedMs: 0 };
      const missing: Node[] = [];
      const seenMissing = new Set<Node>();
      for (const n of nodes) {
        if (!symAtLocCache.has(n) && !seenMissing.has(n)) {
          seenMissing.add(n);
          missing.push(n);
        }
      }
      let elapsedMs = 0;
      if (missing.length > 0) {
        const b0 = performance.now();
        const fetched = checker.getSymbolAtLocation(missing);
        elapsedMs = performance.now() - b0;
        for (let i = 0; i < missing.length; i++) {
          symAtLocCache.set(missing[i]!, fetched[i]);
        }
      }
      return { symbols: nodes.map((n) => symAtLocCache.get(n)), elapsedMs };
    },
    isFromDefaultLibrary,
    isPureDefaultLibrarySymbol,
    hasDefaultLibraryDeclaration,
    isTriadCorePath: (p) => checkIsTriadCorePath(p, corePathCache),
    getHostCapsType() {
      assertActive();
      if (hostCapsTypeCached) return hostCapsTypeValue;
      let found: Type | undefined;
      for (const name of program.getSourceFileNames()) {
        if (!checkIsTriadCorePath(name, corePathCache)) continue;
        const real = resolveRealpath(name);
        if (/[/\\]internal(?:-[a-z0-9-]+)?\.(?:ts|js|d\.ts)$/.test(real)) {
          continue;
        }
        const coreSf = program.getSourceFile(name);
        const modSym = coreSf ? getSymbolAtLocation(coreSf) : undefined;
        const hcSym = modSym ? checker.getMemberInModuleExports(modSym, "HostCaps") : undefined;
        if (hcSym) {
          const t = checker.getDeclaredTypeOfSymbol(hcSym);
          if (t && !isErrorType(t)) {
            found = t;
            break;
          }
        }
      }
      hostCapsTypeCached = true;
      hostCapsTypeValue = found;
      return found;
    },
    isErrorType: (t) => isErrorType(t),
    isAnyType,
    isUnknownType: (t) => (t.flags & TypeFlags.Unknown) !== 0,
    isEvolvingArrayType,
    getTupleTarget,
    getSymbolAtLocation,
    getShorthandValueSymbol: (node) => {
      assertActive();
      return checker.getShorthandAssignmentValueSymbol(node);
    },
    getDeclaredSymbolType,
    getDeclaredTypeOfNode(node) {
      assertActive();
      const sym = getSymbolAtLocation(node);
      if (!sym) return undefined;
      const t = checker.getDeclaredTypeOfSymbol(sym);
      return isErrorType(t) ? undefined : t;
    },
    getTypeAtLocation,
    getTypeFromTypeNode,
    getNonNullableType,
    getTypesOf,
    getTypeArguments,
    isAssignableTo,
    resolveAliased,
    getPropertyOfType,
    typeToString: (t, enclosingDecl) => {
      assertActive();
      return checker.typeToString(t, enclosingDecl, NodeBuilderFlags.NoTruncation);
    },
    makeCachedTypePredicate,
    close: onClose,
  };
}
