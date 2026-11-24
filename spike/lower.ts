import { SyntaxKind, type Node, type SourceFile, type ts } from "./ts-host.ts";
import { isNumIrType, isOwnedIrType, type IrBinOp, type IrExpr, type IrFn, type IrLayer, type IrModule, type IrNumType, type IrParam, type IrStmt, type IrType } from "./ir.ts";

interface LowerEnv {
  readonly sf: SourceFile;
  readonly fnLayer: IrLayer;
  readonly fns: Map<string, { layer: IrLayer; params: IrParam[]; ret: IrType }>;
  readonly scopes: Map<string, IrType>[];
  readonly ownedScopes: { name: string; ty: IrType }[][];
  readonly allOwned: { name: string; ty: IrType }[];
}

function posOf(sf: SourceFile, n: Node): { line: number; col: number } {
  const lc = sf.getLineAndCharacterOfPosition(n.getStart(sf));
  return { line: lc.line + 1, col: lc.character + 1 };
}

function detectLayer(fn: ts.FunctionDeclaration): IrLayer | "managed" {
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

function parseIrType(node: ts.TypeNode | undefined): IrType {
  if (!node) throw new Error("strict/rt functions require explicit parameter and return types");
  if (node.kind === SyntaxKind.BooleanKeyword) return "bool";
  if (node.kind === SyntaxKind.VoidKeyword) return "void";
  if (node.kind === SyntaxKind.TypeReference) {
    const tr = node as ts.TypeReferenceNode;
    if (tr.typeName.kind !== SyntaxKind.Identifier) {
      throw new Error("Unsupported qualified type in strict/rt spike");
    }
    const name = (tr.typeName as ts.Identifier).text;
    if (name === "f32" || name === "f64" || name === "i32" || name === "u32" || name === "usize") return name;
    if (name === "Alloc") return { k: "alloc" };
    if (name === "Ref" || name === "Mut") {
      const inner = parseIrType(tr.typeArguments?.[0]);
      if (typeof inner === "object" && inner.k === "slice") {
        return { k: "slice", elem: inner.elem, mut: name === "Mut" };
      }
      throw new Error(`Unsupported ${name}<...> target in spike`);
    }
    if (name === "Slice") {
      const elem = parseIrType(tr.typeArguments?.[0]);
      if (elem !== "f32") throw new Error("Spike Slice<T> currently supports f32");
      return { k: "slice", elem: "f32", mut: false };
    }
    if (name === "Vec") {
      const elem = parseIrType(tr.typeArguments?.[0]);
      if (elem !== "f32") throw new Error("Spike Vec<T> currently supports f32");
      return { k: "vec", elem: "f32" };
    }
    throw new Error(`Unsupported type in strict/rt spike: ${name}`);
  }
  throw new Error(`Unsupported TypeNode kind ${node.kind} in strict/rt spike`);
}

function lookupVar(env: LowerEnv, name: string): IrType {
  for (let i = env.scopes.length - 1; i >= 0; i--) {
    const t = env.scopes[i]!.get(name);
    if (t) return t;
  }
  throw new Error(`Unknown local/param in strict/rt: ${name}`);
}

function currentLiveOwnedDrops(env: LowerEnv): IrStmt[] {
  const drops: IrStmt[] = [];
  for (let i = env.ownedScopes.length - 1; i >= 0; i--) {
    const scopeOwned = env.ownedScopes[i]!;
    for (let j = scopeOwned.length - 1; j >= 0; j--) {
      const item = scopeOwned[j]!;
      drops.push({ k: "drop", name: item.name, ty: item.ty });
    }
  }
  return drops;
}

function lowerExpr(env: LowerEnv, node: ts.Expression, want?: IrType): IrExpr {
  if (node.kind === SyntaxKind.NumericLiteral) {
    const val = Number((node as ts.NumericLiteral).text);
    const ty: IrNumType = want && isNumIrType(want) ? want : "f64";
    return { k: "lit", ty, value: val };
  }
  if (node.kind === SyntaxKind.TrueKeyword) return { k: "lit", ty: "bool", value: true };
  if (node.kind === SyntaxKind.FalseKeyword) return { k: "lit", ty: "bool", value: false };
  if (node.kind === SyntaxKind.Identifier) {
    const name = (node as ts.Identifier).text;
    return { k: "var", ty: lookupVar(env, name), name };
  }
  if (node.kind === SyntaxKind.ParenthesizedExpression) {
    return lowerExpr(env, (node as ts.ParenthesizedExpression).expression, want);
  }
  if (node.kind === SyntaxKind.BinaryExpression) {
    const bin = node as ts.BinaryExpression;
    const op = mapBinOp(bin.operatorToken.kind);
    const isCmp = op === "<" || op === "<=" || op === ">" || op === ">=" || op === "===" || op === "!==";
    const left = lowerExpr(env, bin.left, isCmp ? undefined : want);
    const right = lowerExpr(env, bin.right, isCmp ? left.ty : left.ty);
    const finalLeft = isCmp && left.k === "lit" && isNumIrType(right.ty)
      ? { ...left, ty: right.ty }
      : left;
    return {
      k: "bin",
      ty: isCmp ? "bool" : finalLeft.ty,
      op,
      left: finalLeft,
      right,
    };
  }
  if (node.kind === SyntaxKind.PropertyAccessExpression) {
    const pa = node as ts.PropertyAccessExpression;
    if (pa.name.text === "length") {
      const target = lowerExpr(env, pa.expression);
      const isVec = typeof target.ty === "object" && target.ty.k === "vec";
      return { k: "len", ty: "usize", target, isVec };
    }
    throw new Error(`Unsupported property access in strict/rt spike: .${pa.name.text}`);
  }
  if (node.kind === SyntaxKind.CallExpression) {
    const call = node as ts.CallExpression;
    const { line, col } = posOf(env.sf, call);

    if (call.expression.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = call.expression as ts.PropertyAccessExpression;
      if (pa.expression.kind === SyntaxKind.Identifier && (pa.expression as ts.Identifier).text === "Vec" && pa.name.text === "create") {
        if (env.fnLayer === "rt") throw new Error("E4004: Vec.create is forbidden in 'use rt'");
        const cap = lowerExpr(env, call.arguments[1]!, "usize");
        return { k: "vecCreate", ty: { k: "vec", elem: "f32" }, cap, line, col };
      }
      if (pa.name.text === "get") {
        const target = lowerExpr(env, pa.expression);
        const index = lowerExpr(env, call.arguments[0]!, "usize");
        const isVec = typeof target.ty === "object" && target.ty.k === "vec";
        return { k: "sliceGet", ty: "f32", target, index, isVec, line, col };
      }
      throw new Error(`Unsupported method call in strict/rt spike: .${pa.name.text}`);
    }

    if (call.expression.kind === SyntaxKind.Identifier) {
      const fnName = (call.expression as ts.Identifier).text;
      if (fnName === "f32" || fnName === "f64" || fnName === "i32" || fnName === "usize") {
        const inner = lowerExpr(env, call.arguments[0]!);
        return { k: "cast", ty: fnName, expr: inner };
      }
      const sig = env.fns.get(fnName);
      if (!sig) throw new Error(`Unknown strict/rt callee in spike: ${fnName}`);
      if (env.fnLayer === "rt" && sig.layer !== "rt") {
        throw new Error(`E4001: 'use rt' function cannot call non-rt function '${fnName}'`);
      }
      const args = call.arguments.map((a, idx) => {
        const paramTy = sig.params[idx]!.ty;
        const expr = lowerExpr(env, a, paramTy);
        const asSlice =
          typeof paramTy === "object" &&
          paramTy.k === "slice" &&
          typeof expr.ty === "object" &&
          expr.ty.k === "vec";
        return { expr, asSlice };
      });
      return { k: "call", ty: sig.ret, fn: fnName, args, line, col };
    }
  }
  throw new Error(`Unsupported expression kind ${node.kind} in strict/rt spike`);
}

function mapBinOp(kind: SyntaxKind): IrBinOp {
  switch (kind) {
    case SyntaxKind.PlusToken: return "+";
    case SyntaxKind.MinusToken: return "-";
    case SyntaxKind.AsteriskToken: return "*";
    case SyntaxKind.LessThanToken: return "<";
    case SyntaxKind.LessThanEqualsToken: return "<=";
    case SyntaxKind.GreaterThanToken: return ">";
    case SyntaxKind.GreaterThanEqualsToken: return ">=";
    case SyntaxKind.EqualsEqualsEqualsToken: return "===";
    case SyntaxKind.ExclamationEqualsEqualsToken: return "!==";
    default: throw new Error(`Unsupported binary operator kind ${kind} in strict/rt spike`);
  }
}

function lowerBlock(env: LowerEnv, stmts: readonly ts.Statement[]): IrStmt[] {
  const scope = new Map<string, IrType>();
  const owned: { name: string; ty: IrType }[] = [];
  env.scopes.push(scope);
  env.ownedScopes.push(owned);

  const out: IrStmt[] = [];
  let terminated = false;

  for (const s of stmts) {
    if (s.kind === SyntaxKind.ExpressionStatement) {
      const expr = (s as ts.ExpressionStatement).expression;
      if (expr.kind === SyntaxKind.StringLiteral) continue; // directive prologue
      if (expr.kind === SyntaxKind.CallExpression) {
        const call = expr as ts.CallExpression;
        const { line, col } = posOf(env.sf, call);
        if (call.expression.kind === SyntaxKind.Identifier && (call.expression as ts.Identifier).text === "requires") {
          out.push({ k: "requires", cond: lowerExpr(env, call.arguments[0]!, "bool"), line, col });
          continue;
        }
        if (
          call.expression.kind === SyntaxKind.PropertyAccessExpression &&
          (call.expression as ts.PropertyAccessExpression).name.text === "push"
        ) {
          if (env.fnLayer === "rt") throw new Error("E4004: Vec.push is forbidden in 'use rt'");
          const pa = call.expression as ts.PropertyAccessExpression;
          if (pa.expression.kind !== SyntaxKind.Identifier) throw new Error("Expected identifier receiver for push");
          const target = (pa.expression as ts.Identifier).text;
          out.push({ k: "vecPush", target, value: lowerExpr(env, call.arguments[0]!, "f32"), line, col });
          continue;
        }
      }
      if (expr.kind === SyntaxKind.BinaryExpression) {
        const bin = expr as ts.BinaryExpression;
        if (bin.operatorToken.kind === SyntaxKind.EqualsToken && bin.left.kind === SyntaxKind.Identifier) {
          const name = (bin.left as ts.Identifier).text;
          const ty = lookupVar(env, name);
          out.push({ k: "assign", name, ty, value: lowerExpr(env, bin.right, ty) });
          continue;
        }
      }
      throw new Error(`Unsupported expression statement kind ${expr.kind} in strict/rt spike`);
    }

    if (s.kind === SyntaxKind.VariableStatement) {
      const decl = (s as ts.VariableStatement).declarationList.declarations[0]!;
      const name = (decl.name as ts.Identifier).text;
      const explicitTy = decl.type ? parseIrType(decl.type) : undefined;
      const init = lowerExpr(env, decl.initializer!, explicitTy);
      const ty = explicitTy ?? init.ty;
      scope.set(name, ty);
      if (isOwnedIrType(ty)) {
        owned.push({ name, ty });
        env.allOwned.push({ name, ty });
      }
      out.push({ k: "let", name, ty, init });
      continue;
    }

    if (s.kind === SyntaxKind.IfStatement) {
      const ifs = s as ts.IfStatement;
      const cond = lowerExpr(env, ifs.expression, "bool");
      const thenStmts = ifs.thenStatement.kind === SyntaxKind.Block
        ? lowerBlock(env, (ifs.thenStatement as ts.Block).statements)
        : lowerBlock(env, [ifs.thenStatement]);
      const elseStmts = ifs.elseStatement
        ? ifs.elseStatement.kind === SyntaxKind.Block
          ? lowerBlock(env, (ifs.elseStatement as ts.Block).statements)
          : lowerBlock(env, [ifs.elseStatement])
        : undefined;
      out.push({ k: "if", cond, then: thenStmts, ...(elseStmts ? { else: elseStmts } : {}) });
      continue;
    }

    if (s.kind === SyntaxKind.ForStatement) {
      const fs = s as ts.ForStatement;
      const loopScope = new Map<string, IrType>();
      const loopOwned: { name: string; ty: IrType }[] = [];
      env.scopes.push(loopScope);
      env.ownedScopes.push(loopOwned);

      const vdl = fs.initializer as ts.VariableDeclarationList;
      const decl = vdl.declarations[0]!;
      const varName = (decl.name as ts.Identifier).text;
      const varTy = parseIrType(decl.type);
      const init = lowerExpr(env, decl.initializer!, varTy);
      loopScope.set(varName, varTy);
      const cond = lowerExpr(env, fs.condition!, "bool");
      const inc = fs.incrementor as ts.BinaryExpression;
      const stepName = (inc.left as ts.Identifier).text;
      const stepOp = inc.operatorToken.kind === SyntaxKind.PlusEqualsToken ? "+=" : "-=";
      const stepVal = lowerExpr(env, inc.right, varTy);
      const body = fs.statement.kind === SyntaxKind.Block
        ? lowerBlock(env, (fs.statement as ts.Block).statements)
        : lowerBlock(env, [fs.statement]);

      env.ownedScopes.pop();
      env.scopes.pop();
      out.push({ k: "for", varName, varTy, init, cond, stepName, stepOp, stepVal, body });
      continue;
    }

    if (s.kind === SyntaxKind.ReturnStatement) {
      const rs = s as ts.ReturnStatement;
      const value = rs.expression ? lowerExpr(env, rs.expression) : undefined;
      // Drop all live owned locals across active scopes (emitter evaluates return expr first, then drops).
      const drops = currentLiveOwnedDrops(env);
      out.push({ k: "return", ...(value ? { value } : {}), drops });
      terminated = true;
      continue;
    }

    throw new Error(`Unsupported statement kind ${s.kind} in strict/rt spike`);
  }

  if (!terminated) {
    for (let j = owned.length - 1; j >= 0; j--) {
      const item = owned[j]!;
      out.push({ k: "drop", name: item.name, ty: item.ty });
    }
  }

  env.ownedScopes.pop();
  env.scopes.pop();
  return out;
}

export function lowerStrictFunctions(sf: SourceFile): IrModule {
  const fnDecls: { decl: ts.FunctionDeclaration; name: string; layer: IrLayer; params: IrParam[]; ret: IrType }[] = [];
  const sigMap = new Map<string, { layer: IrLayer; params: IrParam[]; ret: IrType }>();

  for (const s of sf.statements) {
    if (s.kind !== SyntaxKind.FunctionDeclaration) continue;
    const fn = s as ts.FunctionDeclaration;
    const layer = detectLayer(fn);
    if (layer === "managed") continue;
    const name = fn.name?.text;
    if (!name || !fn.body) continue;
    const params = fn.parameters.map((p) => ({
      name: (p.name as ts.Identifier).text,
      ty: parseIrType(p.type),
    }));
    const ret = parseIrType(fn.type);
    if (layer === "rt" && params.some((p) => typeof p.ty === "object" && p.ty.k === "alloc")) {
      throw new Error(`E4006: 'use rt' function '${name}' cannot accept Alloc capability`);
    }
    sigMap.set(name, { layer, params, ret });
    fnDecls.push({ decl: fn, name, layer, params, ret });
  }

  const fns: IrFn[] = [];
  for (const item of fnDecls) {
    const paramScope = new Map<string, IrType>(item.params.map((p) => [p.name, p.ty]));
    const env: LowerEnv = {
      sf,
      fnLayer: item.layer,
      fns: sigMap,
      scopes: [paramScope],
      ownedScopes: [[]],
      allOwned: [],
    };
    const body = lowerBlock(env, item.decl.body!.statements);
    fns.push({
      name: item.name,
      layer: item.layer,
      params: item.params,
      ret: item.ret,
      body,
      ownedLocals: env.allOwned,
    });
  }

  return { fns };
}
