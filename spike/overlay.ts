import { resolve } from "node:path";
import {
  NodeFlags,
  SyntaxKind,
  openTsProject,
  type Node,
  type SourceFile,
  type TsDiag,
  type ts,
} from "./ts-host.ts";

export interface TriadDiagnostic {
  readonly code: string;
  readonly line: number;
  readonly col: number;
  readonly pos: number;
  readonly message: string;
  readonly data?: Record<string, unknown>;
}

export interface OverlayTiming {
  readonly startupMs: number;
  readonly snapshotMs: number;
  readonly semanticMs: number;
  readonly batchTypesMs: number;
  readonly batchSymbolsMs: number;
  readonly typeNodeCount: number;
  readonly symbolNodeCount: number;
}

export interface OverlayResult {
  readonly diagnostics: readonly TriadDiagnostic[];
  readonly timing: OverlayTiming;
}

const BANNED_AMBIENT_GLOBALS = new Set([
  "console",
  "process",
  "fetch",
  "globalThis",
  "window",
  "document",
  "setTimeout",
  "setInterval",
  "Date",
  "eval",
]);

const BANNED_AMBIENT_MEMBERS = new Map<string, Set<string>>([
  ["Math", new Set(["random"])],
  ["JSON", new Set(["parse"])],
]);

type Layer = "managed" | "strict" | "rt";

function fnLayer(fn: ts.FunctionDeclaration): Layer {
  const first = fn.body?.statements[0];
  if (first && first.kind === SyntaxKind.ExpressionStatement) {
    const expr = (first as ts.ExpressionStatement).expression;
    if (expr.kind === SyntaxKind.StringLiteral) {
      const text = (expr as ts.StringLiteral).text;
      if (text === "use rt") return "rt";
      if (text === "use owned") return "strict";
    }
  }
  return "managed";
}

function posOf(sf: SourceFile, offset: number): { line: number; col: number } {
  const lc = sf.getLineAndCharacterOfPosition(offset);
  return { line: lc.line + 1, col: lc.character + 1 };
}

export function checkTriadProject(tsconfigPath: string, filePath: string): OverlayResult {
  const absFile = resolve(filePath);
  const host = openTsProject(tsconfigPath);
  try {
    const sf = host.getSourceFile(absFile);
    if (!sf) throw new Error(`overlay: source file not found in project: ${absFile}`);

    const syntaxDiags = host.getSyntacticDiagnostics(absFile);
    const { diags: semanticDiags, elapsedMs: semanticMs } = host.getSemanticDiagnostics(absFile);

    const out: TriadDiagnostic[] = [];
    const emit = (code: string, node: Node, message: string, data?: Record<string, unknown>): void => {
      const pos = node.getStart(sf);
      const { line, col } = posOf(sf, pos);
      out.push({ code, line, col, pos, message, ...(data ? { data } : {}) });
    };

    for (const d of syntaxDiags) {
      const { line, col } = posOf(sf, d.pos);
      out.push({ code: `TS${d.code}`, line, col, pos: d.pos, message: d.text });
    }

    // Top-level mutable variable check (E5002).
    const topVarLists = new Set<Node>();
    for (const stmt of sf.statements) {
      if (stmt.kind === SyntaxKind.VariableStatement) {
        const declList = (stmt as ts.VariableStatement).declarationList;
        if ((declList.flags & NodeFlags.Const) === 0 && (declList.flags & NodeFlags.Let) !== 0) {
          topVarLists.add(declList);
          emit("E5002", declList, "Mutable top-level binding is forbidden; use const or pass state explicitly");
        }
      }
    }

    // Collect AST checks + nodes for single-batch tsgo IPC queries.
    const boolChecks: Node[] = [];
    const promiseChecks: Node[] = [];
    const rtParamChecks: { fnName: string; param: ts.ParameterDeclaration }[] = [];
    const implicitAnyNodes: { node: Node; kind: string }[] = [];
    const globalIdChecks: { id: ts.Identifier; memberOf?: string; targetNode: Node }[] = [];

    const visit = (node: Node, currentLayer: Layer): void => {
      let nextLayer = currentLayer;

      if (node.kind === SyntaxKind.FunctionDeclaration) {
        const fn = node as ts.FunctionDeclaration;
        nextLayer = fnLayer(fn);
        if (nextLayer === "rt") {
          const fnName = fn.name?.text ?? "<anon>";
          for (const p of fn.parameters) {
            rtParamChecks.push({ fnName, param: p });
          }
        }
        for (const p of fn.parameters) {
          if (!p.type && !p.initializer) implicitAnyNodes.push({ node: p, kind: "param" });
        }
      } else if (node.kind === SyntaxKind.VariableDeclarationList) {
        const vdl = node as ts.VariableDeclarationList;
        if (!topVarLists.has(vdl) && (vdl.flags & (NodeFlags.Let | NodeFlags.Const)) === 0) {
          emit("E1001", vdl, "'var' is forbidden; use 'const' or 'let'");
        }
      } else if (node.kind === SyntaxKind.AnyKeyword) {
        emit("E1004", node, "'any' is forbidden; use 'unknown' and narrow explicitly");
      } else if (node.kind === SyntaxKind.AsExpression) {
        emit("E1005", node, "'as' type assertions are forbidden; use type narrowing or validated casts");
      } else if (node.kind === SyntaxKind.NonNullExpression) {
        emit("E1006", node, "Non-null assertion '!' is forbidden; check explicitly");
      } else if (node.kind === SyntaxKind.ThrowStatement || node.kind === SyntaxKind.TryStatement) {
        emit("E1007", node, "'throw'/'try'/'catch' is forbidden; return Result<T, E> instead");
      } else if (node.kind === SyntaxKind.BinaryExpression) {
        const bin = node as ts.BinaryExpression;
        const op = bin.operatorToken.kind;
        if (op === SyntaxKind.EqualsEqualsToken || op === SyntaxKind.ExclamationEqualsToken) {
          emit("E1002", bin.operatorToken, "Loose equality '=='/'!=' is forbidden; use '===' or '!=='");
        } else if (op === SyntaxKind.AmpersandAmpersandToken || op === SyntaxKind.BarBarToken) {
          boolChecks.push(bin.left, bin.right);
        }
      } else if (node.kind === SyntaxKind.PrefixUnaryExpression) {
        const un = node as ts.PrefixUnaryExpression;
        if (un.operator === SyntaxKind.ExclamationToken) {
          boolChecks.push(un.operand);
        }
      } else if (
        node.kind === SyntaxKind.IfStatement ||
        node.kind === SyntaxKind.WhileStatement ||
        node.kind === SyntaxKind.DoStatement
      ) {
        boolChecks.push((node as ts.IfStatement | ts.WhileStatement | ts.DoStatement).expression);
      } else if (node.kind === SyntaxKind.ForStatement) {
        const f = node as ts.ForStatement;
        if (f.condition) boolChecks.push(f.condition);
      } else if (node.kind === SyntaxKind.ConditionalExpression) {
        boolChecks.push((node as ts.ConditionalExpression).condition);
      } else if (node.kind === SyntaxKind.ExpressionStatement) {
        const es = node as ts.ExpressionStatement;
        // Skip directive prologues and direct contract calls.
        if (es.expression.kind !== SyntaxKind.StringLiteral) {
          promiseChecks.push(es.expression);
        }
      } else if (node.kind === SyntaxKind.PropertyAccessExpression) {
        const pa = node as ts.PropertyAccessExpression;
        if (pa.expression.kind === SyntaxKind.Identifier) {
          const base = (pa.expression as ts.Identifier).text;
          const bannedMembers = BANNED_AMBIENT_MEMBERS.get(base);
          if (bannedMembers?.has(pa.name.text)) {
            globalIdChecks.push({ id: pa.expression as ts.Identifier, memberOf: pa.name.text, targetNode: pa });
          }
        }
      } else if (node.kind === SyntaxKind.Identifier) {
        const id = node as ts.Identifier;
        if (BANNED_AMBIENT_GLOBALS.has(id.text) && !isDeclarationOrMemberName(id)) {
          globalIdChecks.push({ id, targetNode: id });
        }
      }

      node.forEachChild((child) => visit(child, nextLayer));
    };
    visit(sf, "managed");

    // Batch 1: All type queries in one IPC round-trip.
    const allTypeNodes: Node[] = [
      ...boolChecks,
      ...promiseChecks,
      ...rtParamChecks.map((x) => x.param),
      ...implicitAnyNodes.map((x) => x.node),
    ];
    const { types, elapsedMs: batchTypesMs } = host.batchGetTypes(allTypeNodes);

    let cursor = 0;
    for (const n of boolChecks) {
      const t = types[cursor++];
      if (t && !host.isBooleanType(t) && !host.isAnyType(t)) {
        emit("E2004", n, `Implicit truthiness on '${host.typeToString(t)}' is forbidden; compare explicitly`, {
          type: host.typeToString(t),
        });
      }
    }
    for (const n of promiseChecks) {
      const t = types[cursor++];
      if (t && host.isPromiseType(t)) {
        emit("E2002", n, "Unawaited Promise statement; await it explicitly", { kind: "unawaited-promise" });
      }
    }
    for (const item of rtParamChecks) {
      const t = types[cursor++];
      if (t && host.hasCapabilityMarker(t)) {
        emit("E4006", item.param, `Capability '${host.typeToString(t)}' cannot enter 'use rt' function '${item.fnName}'`, {
          fn: item.fnName,
          type: host.typeToString(t),
        });
      }
    }
    for (const item of implicitAnyNodes) {
      const t = types[cursor++];
      if (t && host.isAnyType(t)) {
        emit("E1004", item.node, "Implicit 'any' is forbidden; add an explicit type annotation", { kind: item.kind });
      }
    }

    // Batch 2: All symbol queries for ambient globals in one IPC round-trip.
    const { symbols, elapsedMs: batchSymbolsMs } = host.batchGetSymbols(globalIdChecks.map((g) => g.id));
    const ambientErrorSpans = new Set<number>();
    for (let i = 0; i < globalIdChecks.length; i++) {
      const item = globalIdChecks[i]!;
      const sym = symbols[i];
      const isGlobal = sym === undefined || host.isDefaultLibrarySymbol(sym);
      if (isGlobal) {
        const label = item.memberOf ? `${item.id.text}.${item.memberOf}` : item.id.text;
        ambientErrorSpans.add(item.id.getStart(sf));
        emit("E5001", item.targetNode, `Ambient/non-deterministic global '${label}' is forbidden; pass a capability instead`, {
          global: label,
        });
      }
    }

    // Append tsgo semantic diagnostics except TS2304/TS2584 already explained by E5001.
    for (const d of semanticDiags) {
      if ((d.code === 2304 || d.code === 2584) && ambientErrorSpans.has(d.pos)) continue;
      const { line, col } = posOf(sf, d.pos);
      out.push({ code: `TS${d.code}`, line, col, pos: d.pos, message: d.text });
    }

    out.sort((a, b) => a.pos - b.pos || a.code.localeCompare(b.code));
    return {
      diagnostics: out,
      timing: {
        startupMs: host.timings.startupMs,
        snapshotMs: host.timings.snapshotMs,
        semanticMs,
        batchTypesMs,
        batchSymbolsMs,
        typeNodeCount: allTypeNodes.length,
        symbolNodeCount: globalIdChecks.length,
      },
    };
  } finally {
    host.close();
  }
}

function isDeclarationOrMemberName(id: ts.Identifier): boolean {
  const p = id.parent;
  if (!p) return false;
  if (p.kind === SyntaxKind.PropertyAccessExpression && (p as ts.PropertyAccessExpression).name === id) return true;
  if (p.kind === SyntaxKind.PropertySignature || p.kind === SyntaxKind.MethodSignature) return true;
  if (p.kind === SyntaxKind.PropertyDeclaration || p.kind === SyntaxKind.MethodDeclaration) return true;
  if (p.kind === SyntaxKind.VariableDeclaration && (p as ts.VariableDeclaration).name === id) return true;
  if (p.kind === SyntaxKind.Parameter && (p as ts.ParameterDeclaration).name === id) return true;
  if (p.kind === SyntaxKind.FunctionDeclaration && (p as ts.FunctionDeclaration).name === id) return true;
  return false;
}
