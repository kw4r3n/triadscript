export interface ExplainExample {
  readonly bad: string;
  readonly good: string;
}

export interface ExplainEntry {
  readonly code: string;
  readonly phase: "P1" | "P2" | "P3" | "P4" | "runtime";
  readonly title: string;
  readonly description: string;
  readonly remediation: string;
  readonly kinds?: Readonly<Record<string, string>>;
  readonly examples?: readonly ExplainExample[];
}

const e = (
  code: string,
  phase: ExplainEntry["phase"],
  title: string,
  description: string,
  remediation: string,
  kinds?: Readonly<Record<string, string>>,
): [string, ExplainEntry] => [code, { code, phase, title, description, remediation, ...(kinds ? { kinds } : {}) }];

const EXAMPLES: Readonly<Record<string, readonly ExplainExample[]>> = {
  E1001: [{ bad: "var n = 0;", good: "let n = 0;" }],
  E1002: [{ bad: "if (a == b) {}", good: "if (a === b) {}" }],
  E1004: [
    {
      bad: "function f(x: any) { return x.id; }",
      good: 'function f(x: unknown): number | undefined {\n  if (typeof x === "object" && x !== null && "id" in x && typeof x.id === "number") return x.id;\n  return undefined;\n}',
    },
  ],
  E1005: [
    { bad: "const cfg = JSON.parse(text) as Config;", good: "const r = Json.parse(text); // Result<unknown, JsonError>; narrow r.value, then build a Config" },
    { bad: "const n = x as i32;", good: "const n = i32(x); // range-checked, traps T003" },
  ],
  E1006: [{ bad: "const v = xs[0]!;", good: "const v = xs[0] ?? 0;" }],
  E1007: [
    {
      bad: 'function parse(s: string): number {\n  if (s === "") throw new Error("empty");\n  return Number(s);\n}',
      good: 'function parse(s: string): Result<number, string> {\n  if (s === "") return Result.err("empty");\n  return Result.ok(Number(s));\n}',
    },
    { bad: "try { risky(); } catch (e) { /* ... */ }", good: "const r = js.try(() => risky()); // Result<T, JsError>" },
  ],
  E2002: [{ bad: "async function f() { work(); }", good: "async function f() { await work(); }" }],
  E2003: [{ bad: "const c = a + b; // a: i32, b: u32", good: "const c = a + i32(b);" }],
  E2004: [{ bad: "if (s) { /* ... */ }", good: "if (s.length > 0) { /* ... */ }" }],
  E2005: [{ bad: "const xs: (string | number)[] = strs; // strs: string[]", good: "const xs: readonly (string | number)[] = strs;" }],
  E2007: [{ bad: "const q = a / b; // i32", good: "const q = divTrunc(a, b);" }],
  E2015: [
    {
      bad: 'fs.writeText(path, text);',
      good: 'const r = fs.writeText(path, text);\nif (r.kind === "err") return r;',
    },
  ],
  E3001: [
    {
      bad: "consume(buf);\nconsume(buf); // buf was moved",
      good: "function sum(xs: Ref<Slice<i32>>): i32 { /* ... */ }\nsum(buf);\nsum(buf);",
    },
  ],
  E3004: [{ bad: "function f(s: Slice<f32>): void {}", good: "function f(s: Ref<Slice<f32>>): void {}" }],
  E4002: [{ bad: "const s = { buf: Vec.create<u8>(alloc, n) };", good: "using s = OwnedStruct.create({ buf: Vec.create<u8>(alloc, n) });" }],
  E4004: [
    {
      bad: 'function fill(alloc: Alloc, n: usize) {\n  "use rt";\n  const v = Vec.create<f32>(alloc, n);\n}',
      good: 'function fill(out: Mut<Slice<f32>>): void {\n  "use rt";\n  out.fill(0);\n} // allocate the buffer in managed/strict code and pass it in',
    },
  ],
  E5001: [
    { bad: "console.log(msg);", good: "log.info(msg); // log: Log from @kw4r3n/triad-std, passed as a parameter" },
    { bad: "const v = JSON.parse(text);", good: "const r = Json.parse(text); // Result<unknown, JsonError>" },
  ],
  E5002: [{ bad: "let count = 0;", good: "function next(count: number): number { return count + 1; } // pass state as a parameter" }],
};

const ENTRIES: Record<string, ExplainEntry> = Object.fromEntries([
  // P1 Soundness & Directives
  e(
    "E1001",
    "P1",
    "'var' declaration not allowed",
    "'var' has function-hoisting semantics and unclear mutability outside the TriadScript subset.",
    "Replace 'var' with 'const' (immutable binding) or 'let' (mutable binding).",
  ),
  e(
    "E1002",
    "P1",
    "Loose equality '==' or '!='",
    "Implicit-coercion equality operators are disallowed.",
    "Use strict equality '===' or '!=='.",
  ),
  e(
    "E1004",
    "P1",
    "'any' type is not allowed",
    "TriadScript forbids explicit and implicit 'any' to preserve soundness across managed and native boundaries.",
    "Replace 'any' with a concrete type, generic constraint, or 'unknown' with explicit type narrowing.",
    {
      explicit: "Remove explicit ': any' annotations and replace with a concrete type or 'unknown'.",
      implicit: "Add explicit parameter, return, or binding type annotations so TypeScript does not infer 'any'.",
      "untyped-function": "Annotate function parameters and return types rather than using the untyped 'Function' type.",
      "external-any": "Narrow or wrap values coming from external/ambient declarations whose types contain 'any'.",
    },
  ),
  e(
    "E1005",
    "P1",
    "Type assertion ('as' / '<T>') is not allowed",
    "Unchecked TypeScript type assertions ('as T' and '<T>expr') bypass static type soundness ('as const' is allowed).",
    "Use type narrowing, validated parsers (e.g. Json.parse from @kw4r3n/triad-std), numeric helpers (i32/f32/i64), or 'as const' for literal readonly inference.",
    {
      as: "Remove 'as T' and narrow via control flow, type predicates, or validated constructors ('as const' is allowed).",
      "angle-bracket": "Remove '<T>expr' and use type narrowing or explicit type annotations.",
    },
  ),
  e(
    "E1006",
    "P1",
    "Non-null or definite-assignment assertion ('!') is not allowed",
    "Postfix '!' and definite-assignment 'x!: T' silently bypass nullability or initialization checks.",
    "Narrow explicitly with 'if (x !== undefined && x !== null)', provide a default with 'x ?? fallback', or initialize declarations explicitly.",
    {
      "non-null": "Replace postfix 'x!' with an explicit null/undefined check or '??' fallback.",
      "definite-assignment": "Initialize the variable or class field explicitly instead of using '!:'.",
    },
  ),
  e(
    "E1007",
    "P1",
    "'throw' and 'try/catch' are not allowed",
    "Exceptions are replaced by typed Result<T, E> values and unrecoverable traps.",
    "Return 'Result<T, E>' via 'Result.ok(v)' / 'Result.err(e)', or call 'panic(msg)' for unrecoverable bugs.",
  ),
  e(
    "E1009",
    "P1",
    "Invalid or misplaced layer or unsafe directive",
    "Layer directives '\"use owned\"' and '\"use rt\"' are valid only once at file top or at the top of a named top-level function declaration (and a '\"use rt\"' file cannot downgrade a function to '\"use owned\"'). The modifier '\"use unsafe\"' is valid only once at the top of a named top-level '\"use owned\"' or '\"use rt\"' function (never at file top, in managed functions, or in arrows/methods).",
    "Place '\"use owned\"' or '\"use rt\"' at file top or at the top of a named top-level function body, and place '\"use unsafe\"' only at the top of a named top-level strict/rt function.",
  ),

  // P2 Types, Contracts & Capabilities
  e(
    "E2002",
    "P2",
    "Unawaited Promise statement",
    "A Promise-returning expression statement (or comma-discarded expression) was not awaited.",
    "Await the Promise explicitly ('await expr') or return it instead of discarding it.",
  ),
  e(
    "E2003",
    "P2",
    "Mixed numeric types in operator",
    "In 'strict'/'rt' layers, arithmetic, comparison, bitwise, and equality operators require matching exact numeric widths and signedness (i8..f64).",
    "Convert explicitly with numeric helpers (e.g. 'f32(x)', 'i32(y)', 'usize(n)') or align the variable types.",
  ),
  e(
    "E2004",
    "P2",
    "Condition must be boolean",
    "Conditionals (if, while, do-while, for, ?:, &&, ||, &&=, ||=, !) require 'boolean' rather than truthy/falsy values.",
    "Compare explicitly (e.g. 'x !== 0', 's.length > 0', 'v !== undefined').",
  ),
  e(
    "E2005",
    "P2",
    "Unsound covariant use of mutable array or tuple",
    "Mutable arrays ('T[]') and mutable tuples ('[T, ...]') are invariant; assigning or overriding a narrower mutable array/tuple as a wider mutable array/tuple risks runtime heap pollution.",
    "Use 'readonly' on the target/parameter/member type, copy with '[...]' for direct assignments, or align the element types.",
    {
      "mutable-array-covariance": "Mutable array 'T[]' is invariant; use 'readonly T[]' for covariant read-only access, copy with '[...arr]' on direct assignment, or match element types.",
      "mutable-tuple-covariance": "Mutable tuple '[T, ...]' is invariant; use 'readonly [T, ...]' for covariant read-only access, copy with '[...tuple]' on direct assignment, or match tuple/array types.",
      "owned-struct-readonly": "OwnedStruct 'readonly' fields cannot be stripped to mutable fields; preserve 'readonly' on the target or Ref<OwnedStruct<...>> parameter.",
    },
  ),
  e(
    "E2006",
    "P2",
    "'ensures' predicate does not match return type",
    "The 'ensures(pred)' postcondition predicate parameter type cannot accept the enclosing function's return type (or awaited return type for async functions).",
    "Align the 'ensures' predicate parameter type (or explicit type argument) with the function's return type.",
  ),
  e(
    "E2007",
    "P2",
    "Integer '/' operator is not allowed",
    "In 'strict'/'rt' layers, integer '/' is ambiguous between truncating division and floating-point division.",
    "Use 'divTrunc(a, b)' for integer truncating division or convert operands to f32/f64.",
  ),
  e(
    "E2008",
    "P2",
    "Numeric literal out of range",
    "A numeric literal does not fit cleanly into the target strict/rt integer or float type.",
    "Use an in-range literal or widen the target type.",
  ),
  e(
    "E2009",
    "P4",
    "C header verification failure",
    "A C FFI declaration ('declare module \"c:<pkg>:<header>\"') or 'Ptr.sizeOf<CType<...>>()' failed pkg-config or C compiler header verification.",
    "Install the system headers/pkg-config package and align the declared C function signature, constant type/range, or CStruct layout with the header (inspect 'ccStderr' in diagnostic data).",
  ),
  e(
    "E2010",
    "P3",
    "Non-Send type across isolate or Ring boundary",
    "Types crossing 'Spawn.isolate', 'Port<S, R>', or 'Ring<T>' must satisfy 'Send' (no capabilities, borrows, raw pointers, CHandle, Resource, ArenaBuf/ArenaMark, functions, or closures), and 'Port<S, R>' message types cannot include 'undefined'.",
    "Pass plain data, typed arrays, owned native containers ('Vec'/'Pool'/'Arena'/'OwnedStruct'), 'RingTx'/'RingRx', or 'Port' values across isolate boundaries.",
  ),
  e(
    "E2011",
    "P2",
    "Invalid Spawn.isolate entry function",
    "'Spawn.isolate(entry, ...args)' requires a direct reference to a non-generic top-level managed function declaration.",
    "Define a top-level managed 'async function worker(port: Port<R, S>, ...args)' and pass its identifier directly to 'spawn.isolate(...)'.",
  ),
  e(
    "E2013",
    "P2",
    "Invalid RT audio kernel signature",
    "'rtAudioKernel<S>(render)' requires a non-generic top-level safe '\"use rt\"' function '(state: Mut<S> | S, out: Mut<Slice<f32>>, frames: usize) => void' where 'S' is Native & Send without raw pointers, CHandle, ArenaBuf, or owned Result.",
    "Use a top-level safe '\"use rt\"' render function with a Native & Send state type 'S'.",
  ),
  e(
    "E2014",
    "P2",
    "Invalid '--mode=app' entrypoint 'main'",
    "'triad build --mode=app' ('--target=node' or '--target=browser') and 'triad run' require the entry file to export a callable 'main' function accepting 0..1 parameters compatible with 'HostCaps' and returning 'void | number | Promise<void | number>'. For '--target=native', 'main' must be a '\"use owned\"' or '\"use rt\"' function accepting optional '(alloc?, ffi?, args?)' parameters (with 'args?: Ref<Slice<u8>>') and returning 'void | i32'.",
    "Export 'export function main(host: HostCaps): number | void' (or 'async function main(...)') for Node/Browser, or 'export function main(alloc?: Alloc, ffi?: Ffi, args?: Ref<Slice<u8>>): i32 | void { \"use owned\"; ... }' (or '\"use rt\"') for '--target=native'.",
  ),
  e(
    "E2015",
    "P2",
    "Unused Result<T, E> value",
    "A Result<T, E> value cannot be silently ignored in an expression statement, comma expression, or 'for' loop header; discarding errors or owned Result payloads hides failures and native drops.",
    "Bind and inspect the Result ('if (res.kind === \"err\") ...'), return it, or discard explicitly with 'void expr' (no auto-fix).",
  ),

  // P3 Ownership & Borrowing
  e(
    "E3001",
    "P3",
    "Use of moved value",
    "An owned value in 'strict'/'rt' was moved and cannot be used again.",
    "Borrow with 'Ref<T>' / 'Mut<T>', copy if Copy, or reorder uses.",
    {
      "ensures-moved": "Do not reference an owned binding inside 'ensures(...)' if it may be moved before the function returns; inspect the return value parameter instead.",
    },
  ),
  e(
    "E3002",
    "P3",
    "Move inside loop",
    "Moving an outer owned variable inside a loop would leave it uninitialized on the next iteration.",
    "Borrow the outer value inside the loop or allocate per iteration.",
  ),
  e(
    "E3003",
    "P3",
    "Partial move",
    "Moving part of an owned struct while leaving other owned fields live is disallowed.",
    "Destructure all owned fields together or borrow fields via 'Ref<T>' / 'Mut<T>'.",
  ),
  e(
    "E3004",
    "P3",
    "Borrow escapes allowed scope",
    "A borrowed 'Ref<T>', 'Mut<T>', or 'Slice<T>' cannot escape its call or scope lifetime.",
    "Return or store an owned value instead of a borrow, or finish borrowed operations synchronously.",
    {
      "borrow-position": "'Ref<T>'/'Mut<T>' may only appear as top-level function parameter types.",
      "borrow-default": "Borrow parameters ('Ref<T>'/'Mut<T>') cannot have default initializers.",
      "async-borrow": "'async' functions cannot accept 'Ref<T>'/'Mut<T>' borrow parameters.",
      "generator-borrow": "Generator functions ('function*') cannot accept 'Ref<T>'/'Mut<T>' borrow parameters.",
      "borrow-return": "Functions cannot return a 'Ref<T>', 'Mut<T>', or 'Slice<T>' borrow.",
      "slice-position": "'Slice<T>' parameters must be explicitly wrapped in 'Ref<Slice<T>>' or 'Mut<Slice<T>>'.",
      "borrow-escape": "Do not store, return, yield, or pass a borrow parameter by value outside borrowed parameter positions.",
      "borrow-temp-position": "'borrowSlice'/'view'/'ptr.slice'/'ptr.borrow'/'Resource.borrow' produces a temporary borrow usable only as a direct borrowed argument or method receiver (pass it directly to a helper function taking 'Ref<...>'/'Mut<...>').",
      "resource-position": "'Resource<T>' can only appear as a 'using' local binding.",
      "resource-escape": "'Resource<T>' cannot escape its 'using' binding or be captured by a closure.",
      "reassign-borrow": "Borrow parameters ('Ref<T>'/'Mut<T>') cannot be reassigned.",
      "move-out-of-borrow": "Cannot move or extract an owned field out of a 'Ref<T>' or 'Mut<T>' borrow.",
      "closure-capture": "Closures cannot capture 'Ref<T>', 'Mut<T>', 'Slice<T>', or 'Resource<T>' bindings.",
    },
  ),
  e(
    "E3005",
    "P3",
    "Exclusive Mut<T> aliasing conflict",
    "Multiple overlapping mutable borrows or simultaneous mutable and shared borrows exist for the same root, or optional chaining ('?.') was combined with potentially overlapping borrowed slices.",
    "Separate borrow scopes sequentially, pass disjoint roots, or narrow optional receivers with 'if' before calling with borrowed slices.",
    {
      "optional-chain-slice-overlap": "Narrow the optional receiver/callee with an explicit 'if' check before passing potentially overlapping borrowed 'Slice' arguments.",
    },
  ),
  e(
    "E3006",
    "P3",
    "Cannot pass Ref<T> where Mut<T> is expected",
    "A shared immutable borrow 'Ref<T>' cannot satisfy a mutable borrow 'Mut<T>'.",
    "Request 'Mut<T>' at the enclosing boundary or operate on a mutable owned binding.",
    {
      "readonly-ref": "Cannot mutate fields, call mutating methods, or escalate to 'Mut<T>' through a shared 'Ref<T>' borrow.",
    },
  ),
  e(
    "E3007",
    "P3",
    "Owned value in managed container or closure",
    "Owned strict values cannot be stored inside managed collections or captured by closures.",
    "Store native handles explicitly or transfer ownership at strict/managed boundaries.",
    {
      "managed-container": "Do not store owned native values in managed arrays, tuples, Map/Set/Record, objects, classes, or module top-level bindings.",
      "closure-capture": "Do not capture owned native values in closures; pass them as explicit arguments or 'Ref<T>'/'Mut<T>' parameters.",
    },
  ),
  e(
    "E3008",
    "P3",
    "Invalid move or borrow place expression",
    "Borrow or move requires a valid variable or place expression.",
    "Bind intermediate expressions to a local variable first.",
    {
      "invalid-borrow-place": "Bind the temporary expression to a local variable before passing it to a 'Ref<T>' or 'Mut<T>' parameter.",
    },
  ),

  // P2 Layers, Capabilities & FFI
  e(
    "E4001",
    "P2",
    "Layer call violation",
    "Call violates managed/strict/rt hierarchy ('rt' cannot call 'strict' or 'managed'; 'strict' cannot call 'managed').",
    "Move the helper to a compatible layer or invoke from the outer layer.",
  ),
  e(
    "E4002",
    "P2",
    "Non-Native value in strict/rt layer",
    "Managed-only types (GC arrays, Map, Set, classes, closures, null) cannot be used in 'strict' or 'rt' code, and plain records must contain Copy fields only.",
    "Use Native types (i8..f64, i64/u64, boolean, undefined, Copy records, Result); wrap owned fields in 'OwnedStruct.create<T>({ ... })' or keep separate owned bindings with 'using'.",
  ),
  e(
    "E4003",
    "P2",
    "Invalid strict/rt function reference",
    "Indirect function calls in 'strict'/'rt' require allowed static function references.",
    "Pass a named top-level function matching the layer constraints.",
  ),
  e(
    "E4004",
    "P2",
    "Allocation not allowed in 'use rt'",
    "Real-time ('\"use rt\"') functions cannot allocate, grow buffers, or drop heap resources.",
    "Pre-allocate buffers in 'managed'/'strict' setup and pass 'Ref<Slice<T>>' or 'Mut<Slice<T>>' into 'rt'.",
  ),
  e(
    "E4005",
    "P2",
    "Recursion not allowed in 'use rt'",
    "Direct or mutual recursion is forbidden in '\"use rt\"' functions to bound stack usage.",
    "Rewrite recursive logic as a bounded loop.",
  ),
  e(
    "E4006",
    "P2",
    "Capability not allowed in 'use rt'",
    "Real-time ('\"use rt\"') functions cannot accept, hold, or capture Capability types.",
    "Pass pure data or pre-allocated borrows into '\"use rt\"' and keep capability calls in 'managed'/'strict'.",
  ),
  e(
    "E4007",
    "P2",
    "Invalid C FFI signature or type",
    "A type or signature used in 'declare module \"c:...\"', 'Ptr.box', 'Ptr.null', 'Ptr.sizeOf', 'CHandle', or 'cfn' cannot safely cross the C ABI boundary.",
    "Restrict C FFI signatures to C-compatible primitives, CStruct, Ptr<T>, ConstPtr<T>, and void; pass Native non-borrow non-Resource types to Ptr.box.",
  ),
  e(
    "E4008",
    "P2",
    "Unsafe operation without '\"use unsafe\"'",
    "Calling C functions, manipulating raw Ptr<T>/ConstPtr<T>, calling CHandle.create/get, invoking cfn/cCallRt, or calling functions with raw Ptr/CType/CStruct signatures requires '\"use unsafe\"'.",
    "Mark the enclosing named top-level strict/rt function with '\"use unsafe\"' or encapsulate raw pointers inside CHandle/Resource wrappers.",
  ),
  e(
    "E4009",
    "P2",
    "C-only feature requires C backend",
    "C FFI ('declare module \"c:...\"'), '\"use unsafe\"', raw 'Ptr'/'ConstPtr'/'CHandle', or 't.ffi()' cannot run on Wasm or Browser targets.",
    "Build or test with '--backend=c' on Node.",
  ),
  e(
    "E4010",
    "P2",
    "Polymorphic recursion is not allowed in strict/rt",
    "Generic functions and type aliases in 'strict'/'rt' must monomorphize to a finite set of concrete instantiations; polymorphic recursion (e.g. f<T> instantiating f<Box<T>>) causes unbounded instantiation.",
    "Use fixed-depth types, monomorphic helpers, or an iterative loop with a concrete element type.",
  ),

  // P1/P2 Ambient Globals & Module State
  e(
    "E5001",
    "P2",
    "Ambient or non-deterministic global used",
    "Direct value-position access to ambient/non-deterministic globals (e.g. console, Date, Math.random, JSON.parse, fetch, process) bypasses explicit capability passing.",
    "Pass explicit Capability parameters (or use validated APIs such as Json.parse from @kw4r3n/triad-std).",
  ),
  e(
    "E5002",
    "P1",
    "Mutable, resource, or Capability top-level binding",
    "Top-level 'let', 'var', 'using', 'await using', or module-level 'const'/'export default'/class 'static' fields holding a Capability introduce hidden module-global mutable state, lifecycle, or ambient authority.",
    "Use immutable non-Capability 'const' bindings at module top level and pass mutable state, resources, or Capabilities explicitly as parameters.",
    {
      var: "Replace top-level mutable 'let'/'var' binding with an immutable 'const' or pass mutable state as a parameter.",
      resource: "Move top-level 'using'/'await using' resource bindings inside a function body so their lifecycle is scoped.",
      "top-level-capability": "Do not bind a Capability value at module top level (const, export default, or static class field); create or pass Capabilities explicitly via function parameters.",
    },
  ),
  e(
    "E5003",
    "P2",
    "Unauthorized Capability forgery or internal runtime import",
    "User code cannot mint host capabilities directly, forge internal '__triad*' capability/handle marker properties, or import '@kw4r3n/triad-core/internal'.",
    "Receive capabilities explicitly as function parameters from the host, or use 't.alloc()' / 't.ffi()' / 't.spawn()' / 'createFakeSpawn()' inside top-level 'test(...)' blocks.",
    {
      "internal-import": "Remove '@kw4r3n/triad-core/internal' imports from user code; only host harnesses and compiler-generated glue may import internal runtime APIs.",
      "capability-mint": "Do not call host capability minters ('createHostAlloc', 'createHostFfi') in user code, or 'createFakeSpawn' outside top-level 'test(...)'; accept capabilities as parameters or use 't.alloc()' / 't.spawn()' in tests.",
      "capability-forge": "Do not define '__triadCapability' (outside top-level 'test(...)') or built-in '__triad*' capability/handle marker properties on object literals, classes, or via property mutation.",
    },
  ),

  // P1/P2 Contracts & Tests
  e(
    "E6001",
    "P1",
    "Misplaced contract call",
    "'requires', 'ensures', or 'invariant' appeared outside an allowed leading function or loop contract position.",
    "Place 'requires'/'ensures' at the top of a function body and 'invariant' at the top of a loop body.",
    {
      arity: "Pass exactly 1 non-spread argument to 'requires(cond)', 'ensures(pred)', or 'invariant(cond)'.",
      "value-ref": "Call 'requires'/'ensures'/'invariant' directly in contract position instead of referencing or destructuring them as values.",
    },
  ),
  e(
    "E6002",
    "P2",
    "Impure contract expression",
    "Contract predicates must be deterministic and cannot reference capabilities or mutable effects.",
    "Restrict contracts to pure deterministic checks over parameters and return values.",
    {
      mutation: "Remove assignments, '++'/'--', and 'delete' expressions from contract predicates.",
      "mutating-call": "Do not call mutating methods (e.g. push, set, fill, sort, dispose) inside contract predicates.",
      "mut-borrow": "Do not call functions taking 'Mut<T>' parameters inside contract predicates.",
      async: "Do not use 'await', 'async' functions, or Promise-returning calls inside contract predicates.",
      capability: "Do not reference or pass Capability values inside contract predicates.",
      panic: "Do not call 'panic(...)' inside contract predicates; return a boolean condition instead.",
      resource: "Do not use 'using' or 'await using' resource declarations inside contract predicates.",
      "forAll-in-contract": "Do not call 't.forAll(...)' inside contract predicates.",
      "nondet-call": "Do not call non-deterministic or C FFI functions inside contract predicates.",
    },
  ),
  e(
    "E6003",
    "P1",
    "Misplaced 'test(...)' declaration",
    "'test(...)' declarations must appear as top-level expression statements in a module.",
    "Move 'test(...)' to module top level.",
    {
      arity: "Pass exactly 2 non-spread arguments (name, fn) to 'test(name, fn)'.",
      "value-ref": "Invoke 'test(name, fn)' directly at module top level instead of referencing or destructuring it as a value.",
      "misplaced-test": "Move nested or conditional 'test(...)' calls to module top level.",
    },
  ),
  e(
    "E6004",
    "P2",
    "Invalid 't.forAll(...)' call",
    "'t.forAll(fn, opts?)' requires a direct inline non-async, non-generic function literal with at least one explicitly annotated generatable parameter and 1 to 2 non-spread arguments.",
    "Pass an inline synchronous arrow or function expression '(x: i32, ...) => ...' with explicit generatable parameter types (and optional '{ runs?, seed?, maxRejections? }').",
    {
      arity: "Pass 1 or 2 non-spread arguments (fn, opts?) to 't.forAll(...)'.",
      "not-inline-fn": "Pass a direct inline arrow or function expression literal to 't.forAll(...)'.",
      async: "'t.forAll(...)' only supports synchronous predicates; remove 'async'.",
      generator: "'t.forAll(...)' does not support generator functions.",
      generic: "'t.forAll(...)' predicate cannot have generic type parameters.",
      "no-params": "'t.forAll(...)' predicate must declare at least one parameter.",
      "unsupported-param": "'t.forAll(...)' does not support 'this', rest ('...'), optional ('?'), or default-value parameters.",
      "unannotated-param": "Add an explicit type annotation to every 't.forAll(...)' parameter.",
      "not-generatable": "Use a supported generatable type (i8..f64, i64/u64, boolean, string, null/undefined, string literal union, record, tuple, Array/ReadonlyArray/Set/Map, Result/tagged union, Vec, Ref/Mut<Slice|Vec|OwnedStruct>, OwnedStruct).",
    },
  ),

  // P1 Project Configuration & Ambient C Declarations
  e(
    "E7002",
    "P1",
    "Invalid 'c:' ambient module declaration or import/export",
    "Ambient 'declare module \"c:<pkg>:<header>\"' is only allowed in '*.c.d.ts' files without top-level import/export, cannot be placed in regular '.ts' files, cannot have duplicate symbol names within the same spec, and 'c:...' symbols cannot be re-exported or namespace/default-imported.",
    "Define 'declare module \"c:<pkg>:<header>\"' in an ambient '*.c.d.ts' file (putting 'import type { ... } from \"@kw4r3n/triad-core\"' inside the module block), and use named imports in '.ts' files without re-exporting them.",
  ),
  e(
    "E7003",
    "P1",
    "Missing or mismatched tsconfig.json compiler option",
    "TriadScript requires tsconfig.json to enable strict soundness options ('strict: true' without disabling any strict sub-flag, 'noUncheckedIndexedAccess: true', 'exactOptionalPropertyTypes: true', '\"types\": []', and 'ESNext.Disposable' / 'target: \"ESNext\"') so standard 'tsc' and 'triad check' agree.",
    "Set '\"strict\": true' (without explicit 'false' strict sub-flags), '\"noUncheckedIndexedAccess\": true', '\"exactOptionalPropertyTypes\": true', '\"types\": []', and include '\"ESNext.Disposable\"' in 'lib' (or '\"target\": \"ESNext\"') in tsconfig.json.",
    {
      strict: "Set '\"strict\": true' in compilerOptions without disabling strict sub-flags.",
      noImplicitAny: "Remove '\"noImplicitAny\": false' so strict mode enforces explicit types.",
      strictNullChecks: "Remove '\"strictNullChecks\": false' so null and undefined are checked strictly.",
      strictFunctionTypes: "Remove '\"strictFunctionTypes\": false' to preserve sound function parameter variance.",
      strictBindCallApply: "Remove '\"strictBindCallApply\": false' to keep bind/call/apply type-checked.",
      strictPropertyInitialization: "Remove '\"strictPropertyInitialization\": false' to ensure class properties are initialized.",
      noImplicitThis: "Remove '\"noImplicitThis\": false' to prevent untyped 'this'.",
      useUnknownInCatchVariables: "Remove '\"useUnknownInCatchVariables\": false' to keep catch variables typed as 'unknown'.",
      strictBuiltinIteratorReturn: "Remove '\"strictBuiltinIteratorReturn\": false' to keep built-in iterator return types sound.",
      noUncheckedIndexedAccess: "Set '\"noUncheckedIndexedAccess\": true' in compilerOptions.",
      exactOptionalPropertyTypes: "Set '\"exactOptionalPropertyTypes\": true' in compilerOptions.",
      types: "Set '\"types\": []' explicitly in compilerOptions to prevent silent ambient globals.",
      lib: "Include '\"ESNext.Disposable\"' in compilerOptions.lib (or set '\"target\": \"ESNext\"' without overriding 'lib') for Disposable / Symbol.dispose compatibility.",
    },
  ),

  // Runtime Traps (T001-T015)
  e("T001", "runtime", "Integer overflow", "Checked integer arithmetic overflowed target bounds.", "Use wider types or validate bounds with 'requires'."),
  e("T002", "runtime", "Index out of bounds", "Slice, Vec, or buffer index fell outside valid bounds.", "Check bounds before indexing or iterate within '[0, length)'."),
  e("T003", "runtime", "Invalid numeric cast", "Checked cast from NaN, infinity, or out-of-range number failed.", "Validate finiteness and range before converting."),
  e("T004", "runtime", "Contract 'requires' failed", "A function precondition ('requires(cond)') evaluated to false.", "Fix caller arguments or strengthen validation before calling."),
  e("T005", "runtime", "Contract 'ensures' failed", "A function postcondition ('ensures(pred)') evaluated to false.", "Fix the function logic or update the postcondition."),
  e("T006", "runtime", "Explicit panic or runtime trap", "Triggered by 'panic(msg)', OOM, or stack/runtime failure.", "Inspect message and call site; return Result<T, E> for expected errors."),
  e("T007", "runtime", "Division or remainder by zero", "Integer division or remainder received divisor 0.", "Validate divisor !== 0 before dividing."),
  e("T008", "runtime", "Use of moved or disposed native handle", "Accessed a strict/rt owned handle in managed code after it was moved back to native code or disposed.", "Avoid using owned native handles after moving or disposing them; manage handle lifetimes with 'using'."),
  e("T009", "runtime", "Invalid bitwise shift amount", "Shift amount was negative or >= bit width.", "Validate or mask shift count to [0, bitWidth - 1]."),
  e("T010", "runtime", "Loop 'invariant' failed", "A loop 'invariant(cond)' evaluated to false.", "Fix loop state updates or the invariant predicate."),
  e("T011", "runtime", "Invalid Pool Handle<T>", "Accessed a removed, foreign, or stale Pool Handle<T>.", "Check 'pool.has(h)' before accessing."),
  e("T012", "runtime", "Invalid ArenaBuf<T> or ArenaMark", "Accessed an ArenaBuf<T> or ArenaMark invalidated by 'arena.reset()' or 'arena.rewind()', or belonging to a different Arena.", "Do not use ArenaBuf<T> or ArenaMark across 'arena.reset()', after 'arena.rewind()' to an enclosing mark, or with another Arena."),
  e("T013", "runtime", "Overlapping slice arguments", "Overlapping views passed where an exclusive 'Mut' borrow was required.", "Pass disjoint slice ranges."),
  e("T014", "runtime", "Invalid Ring buffer capacity", "'Ring.create' was called with a capacity that is not a power of two in '1..2^31'.", "Pass a power-of-two capacity in '1..2^31' (e.g. 16, 64, 1024)."),
  e("T015", "runtime", "Null pointer dereference", "Called 'read', 'write', 'offset', 'slice', 'borrow', or 'unbox' on a null Ptr<T> or ConstPtr<T>.", "Check 'ptr.isNull()' before dereferencing or offsetting raw pointers."),
]);

for (const [code, examples] of Object.entries(EXAMPLES)) {
  const entry = ENTRIES[code];
  if (entry) ENTRIES[code] = { ...entry, examples };
}

export const DIAGNOSTIC_CATALOG: Readonly<Record<string, ExplainEntry>> = ENTRIES;

export function explainCode(code: string): ExplainEntry | undefined {
  return ENTRIES[code.trim().toUpperCase()];
}
