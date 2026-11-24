// The ONLY module importing typescript/unstable/*. Isolates tsgo IPC and AST/Checker access.
import { dirname, resolve } from "node:path";
import {
  API,
  DiagnosticCategory,
  TypeFlags,
  isErrorType,
  type Checker,
  type Program,
  type Snapshot,
  type Symbol as TsSymbol,
  type Type,
} from "typescript/unstable/sync";
import { NodeFlags, SyntaxKind, type Node, type SourceFile } from "typescript/unstable/ast";

export { DiagnosticCategory, NodeFlags, SyntaxKind, TypeFlags };
export type * as ts from "typescript/unstable/ast";
export type { Node, SourceFile, TsSymbol, Type };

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

export interface TsProjectHost {
  readonly timings: HostTimings;
  getSourceFile(filePath: string): SourceFile | undefined;
  getSyntacticDiagnostics(filePath: string): readonly TsDiag[];
  getSemanticDiagnostics(filePath: string): { readonly diags: readonly TsDiag[]; readonly elapsedMs: number };
  batchGetTypes(nodes: readonly Node[]): { readonly types: readonly (Type | undefined)[]; readonly elapsedMs: number };
  batchGetSymbols(nodes: readonly Node[]): { readonly symbols: readonly (TsSymbol | undefined)[]; readonly elapsedMs: number };
  isDefaultLibrarySymbol(sym: TsSymbol): boolean;
  hasCapabilityMarker(type: Type): boolean;
  isPromiseType(type: Type): boolean;
  isBooleanType(type: Type): boolean;
  isAnyType(type: Type): boolean;
  typeToString(type: Type): string;
  close(): void;
}

export function openTsProject(tsconfigPath: string): TsProjectHost {
  const absConfig = resolve(tsconfigPath);
  const t0 = performance.now();
  const api = new API({ cwd: dirname(absConfig) });
  const t1 = performance.now();
  const snap: Snapshot = api.updateSnapshot({ openProjects: [absConfig] });
  const t2 = performance.now();

  const project = snap.getProject(absConfig) ?? snap.getProjects()[0];
  if (!project) {
    closeApi(snap, api);
    throw new Error(`ts-host: failed to load project for ${absConfig}`);
  }
  const program: Program = project.program;
  const checker: Checker = project.checker;

  const hasCapabilityMarker = (type: Type, seen = new Set<number>()): boolean => {
    if (seen.has(type.id)) return false;
    seen.add(type.id);
    if (type.isUnionType() || type.isIntersectionType()) {
      return (type.getTypes() ?? []).some((m) => hasCapabilityMarker(m, seen));
    }
    if (type.isTypeParameter()) {
      const base = checker.getBaseConstraintOfType(type);
      return base ? hasCapabilityMarker(base, seen) : false;
    }
    if ((type.flags & TypeFlags.Object) !== 0) {
      return checker.getPropertyOfType(type, "__triadCapability") !== undefined;
    }
    return false;
  };

  const isPromiseType = (type: Type, seen = new Set<number>()): boolean => {
    if (seen.has(type.id)) return false;
    seen.add(type.id);
    if (type.isUnionType()) {
      return (type.getTypes() ?? []).some((m) => isPromiseType(m, seen));
    }
    if (type.getSymbol()?.name === "Promise") return true;
    if (type.isTypeReference() && type.getTarget().getSymbol()?.name === "Promise") return true;
    return false;
  };

  const isBooleanType = (type: Type, seen = new Set<number>()): boolean => {
    if (seen.has(type.id)) return false;
    seen.add(type.id);
    if ((type.flags & TypeFlags.BooleanLike) !== 0) return true;
    if (type.isUnionType()) {
      const members = type.getTypes() ?? [];
      return members.length > 0 && members.every((m) => isBooleanType(m, seen));
    }
    return false;
  };

  return {
    timings: {
      startupMs: t1 - t0,
      snapshotMs: t2 - t1,
    },
    getSourceFile(filePath) {
      return program.getSourceFile(resolve(filePath));
    },
    getSyntacticDiagnostics(filePath) {
      return program.getSyntacticDiagnostics(resolve(filePath)).map((d) => ({
        pos: d.pos,
        end: d.end,
        code: d.code,
        text: d.text,
      }));
    },
    getSemanticDiagnostics(filePath) {
      const s0 = performance.now();
      const raw = program.getSemanticDiagnostics(resolve(filePath));
      const s1 = performance.now();
      return {
        diags: raw.map((d) => ({ pos: d.pos, end: d.end, code: d.code, text: d.text })),
        elapsedMs: s1 - s0,
      };
    },
    batchGetTypes(nodes) {
      if (nodes.length === 0) return { types: [], elapsedMs: 0 };
      const b0 = performance.now();
      const types = checker.getTypeAtLocation(nodes);
      const b1 = performance.now();
      return { types, elapsedMs: b1 - b0 };
    },
    batchGetSymbols(nodes) {
      if (nodes.length === 0) return { symbols: [], elapsedMs: 0 };
      const b0 = performance.now();
      const symbols = checker.getSymbolAtLocation(nodes);
      const b1 = performance.now();
      return { symbols, elapsedMs: b1 - b0 };
    },
    isDefaultLibrarySymbol(sym) {
      const decl = sym.valueDeclaration ?? sym.declarations[0];
      if (!decl) return false;
      return /(?:^|\/)lib(?:\.[^/]+)?\.d\.ts$/.test(decl.path);
    },
    hasCapabilityMarker: (t) => hasCapabilityMarker(t),
    isPromiseType: (t) => isPromiseType(t),
    isBooleanType: (t) => isBooleanType(t),
    isAnyType: (t) => (t.flags & TypeFlags.Any) !== 0 && !isErrorType(t),
    typeToString: (t) => checker.typeToString(t),
    close() {
      closeApi(snap, api);
    },
  };
}

function closeApi(snap: Snapshot | undefined, api: API): void {
  snap?.dispose();
  // shortcut: reaches typescript 7.0.2 client private fields to SIGKILL tsgo before closing pipes, preventing "context canceled" stderr noise (from szigyr D184).
  try {
    (
      api as unknown as {
        client?: { channel?: { child?: { kill(signal: string): boolean } } };
      }
    )?.client?.channel?.child?.kill("SIGKILL");
  } catch {
    // already exited
  }
  api.close();
}
