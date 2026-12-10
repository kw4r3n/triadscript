import { spawnSync } from "node:child_process";
import { Agent as HttpAgent } from "node:http";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";
import { Trap, type Capability, type Js } from "@kw4r3n/triad-core";
import { createHostJs } from "@kw4r3n/triad-core/internal";
import {
  FakeNet,
  Json,
  Url,
  createFakeStd,
  type HttpClient,
  type HttpHandler,
  type HttpResponse,
  type HttpResponseInit,
  type HttpServer,
  type Net,
  type UrlError,
  type UrlParts,
} from "@kw4r3n/triad-std";
import {
  createNodeHttpClient,
  createNodeNet,
  createNodeStd,
  type NodeStdCaps,
} from "@kw4r3n/triad-std/node";
import {
  createBrowserClock,
  createBrowserHttpClient,
  createBrowserLog,
  createBrowserRandom,
  createBrowserStd,
  type BrowserStdCaps,
} from "@kw4r3n/triad-std/browser";
import * as detmath from "@kw4r3n/triad-std/detmath";
import {
  BUNDLED_CORE_ENTRY,
  checkFile as rawCheckFile,
  runTestFile,
} from "../src/index.ts";
import { REPO_ROOT, expectTrapCode, useSharedTsSession, writeStrictConfig } from "./helpers.ts";

const { getSession, makeTempDir } = useSharedTsSession("triad-5b-std-");
const checkFile: typeof rawCheckFile = (file, opts) =>
  rawCheckFile(file, { session: getSession(), ...opts });

const STD_SRC_DIR = join(REPO_ROOT, "packages", "std", "src");

function expectUrlOk(raw: string): UrlParts {
  const res = Url.parse(raw);
  expect(res.kind).toBe("ok");
  if (res.kind !== "ok") {
    throw new Error(`Expected Url.parse('${raw}') to succeed, got: ${res.error.message}`);
  }
  return res.value;
}

function expectUrlErr(raw: string): UrlError {
  const res = Url.parse(raw);
  expect(res.kind).toBe("err");
  if (res.kind !== "err") {
    throw new Error(`Expected Url.parse('${raw}') to fail`);
  }
  expect(res.error.input).toBe(raw);
  expect(res.error.message.length).toBeGreaterThan(0);
  return res.error;
}

describe("Stage 5B-1b: Url pure module", () => {
  test("parses and formats HTTP/HTTPS/IPv6 URLs cleanly under exactOptionalPropertyTypes", () => {
    const simple = expectUrlOk("HTTP://Example.COM");
    expect(simple).toEqual({
      scheme: "http",
      host: "example.com",
      path: "/",
    });
    expect("port" in simple).toBe(false);
    expect("query" in simple).toBe(false);
    expect("fragment" in simple).toBe(false);
    expect(Url.format(simple)).toBe("http://example.com/");

    const full = expectUrlOk("https://api.example.com:8443/v1/items?page=2&tag=a%20b#top");
    expect(full).toEqual({
      scheme: "https",
      host: "api.example.com",
      port: 8443,
      path: "/v1/items",
      query: "page=2&tag=a%20b",
      fragment: "top",
    });
    expect(Url.format(full)).toBe("https://api.example.com:8443/v1/items?page=2&tag=a%20b#top");

    const ipv6 = expectUrlOk("http://[::1]:3000/ws?k=v");
    expect(ipv6).toEqual({
      scheme: "http",
      host: "[::1]",
      port: 3000,
      path: "/ws",
      query: "k=v",
    });
    expect("fragment" in ipv6).toBe(false);
    expect(Url.format(ipv6)).toBe("http://[::1]:3000/ws?k=v");

    expect(
      Url.format({
        scheme: "HTTP",
        host: "::1",
        path: "status",
        query: "",
        fragment: "",
      }),
    ).toBe("http://[::1]/status");

    // Rejects invalid URLs without throwing
    expectUrlErr("");
    expectUrlErr("   ");
    expectUrlErr("/relative/only");
    expectUrlErr("not a url");
    expectUrlErr("1bad://host");
    expectUrlErr("http://");
    expectUrlErr("http://user:pass@host/x");
    expectUrlErr("http://example.com:");
    expectUrlErr("http://example.com:abc");
    expectUrlErr("http://example.com:65536");
    expectUrlErr("http://[::1");
    expectUrlErr("http://a:b:c/x");
    expectUrlErr("http://example.com/bad space");
  });

  test("parseQuery, formatQuery, and resolve handle UTF-8, escaping, edge cases, and prototype safety", () => {
    expect(Url.parseQuery("")).toEqual({});
    expect(Url.parseQuery("?")).toEqual({});
    expect(Url.parseQuery("?a=1&b=hello+world&c=x%2By&flag&tok=a%3Db%3Dc&raw=x=y")).toEqual({
      a: "1",
      b: "hello world",
      c: "x+y",
      flag: "",
      tok: "a=b=c",
      raw: "x=y",
    });

    // Lossless fallback on malformed % escapes & prototype pollution resistance
    const weird = Url.parseQuery("bad=%ZZ&tail=%&__proto__=pollute&constructor=safe");
    expect(weird.bad).toBe("%ZZ");
    expect(weird.tail).toBe("%");
    expect(Object.getPrototypeOf(weird)).toBe(Object.prototype);
    expect(Object.hasOwn(weird, "__proto__")).toBe(true);
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();

    const params = {
      q: "hello 世界 😀",
      plus: "a+b&c=d",
      empty: "",
    };
    const qs = Url.formatQuery(params);
    expect(qs).toBe("q=hello%20%E4%B8%96%E7%95%8C%20%F0%9F%98%80&plus=a%2Bb%26c%3Dd&empty=");
    expect(Url.parseQuery(qs)).toEqual(params);
    expect(Url.formatQuery({})).toBe("");

    // Url.resolve
    const base = "https://example.com:8080/a/b/c.html?x=1#s";
    expect(Url.resolve(base, "/api/preset?v=2")).toEqual({
      kind: "ok",
      value: "https://example.com:8080/api/preset?v=2",
    });
    expect(Url.resolve(base, "../d.html")).toEqual({
      kind: "ok",
      value: "https://example.com:8080/a/d.html",
    });
    expect(Url.resolve(base, "?next=1")).toEqual({
      kind: "ok",
      value: "https://example.com:8080/a/b/c.html?next=1",
    });
    expect(Url.resolve(base, "#frag2")).toEqual({
      kind: "ok",
      value: "https://example.com:8080/a/b/c.html?x=1#frag2",
    });
    expect(Url.resolve(base, "//other.org/z")).toEqual({
      kind: "ok",
      value: "https://other.org/z",
    });
    expect(Url.resolve(base, "http://another.test/p")).toEqual({
      kind: "ok",
      value: "http://another.test/p",
    });
    expect(Url.resolve("https://example.com/a/b/c", "..")).toEqual({
      kind: "ok",
      value: "https://example.com/a/",
    });
    expect(Url.resolve("https://example.com/a/b/c", ".")).toEqual({
      kind: "ok",
      value: "https://example.com/a/b/",
    });
    expect(Url.resolve("https://example.com/a/b/c", "d/..")).toEqual({
      kind: "ok",
      value: "https://example.com/a/b/",
    });
    expect(Url.resolve("https://example.com/a/b/c", "/a/.")).toEqual({
      kind: "ok",
      value: "https://example.com/a/",
    });
    expect(Url.resolve("https://example.com/a/b/c", "/..")).toEqual({
      kind: "ok",
      value: "https://example.com/",
    });
    expect(Url.resolve("https://example.com/a/b?x=1#old", "")).toEqual({
      kind: "ok",
      value: "https://example.com/a/b?x=1",
    });
    expect(Url.resolve("not-a-base", "/x").kind).toBe("err");
  });

  test("encodeComponent and decodeComponent handle RFC 3986 escaping, UTF-8, + preservation, and strict errors", () => {
    expect(Url.encodeComponent("")).toBe("");
    expect(Url.encodeComponent("AZaz09-_.~")).toBe("AZaz09-_.~");
    expect(Url.encodeComponent("a b+c/d?e=f&g%h!'()*")).toBe(
      "a%20b%2Bc%2Fd%3Fe%3Df%26g%25h%21%27%28%29%2A",
    );
    expect(Url.encodeComponent("hello 世界 😀")).toBe("hello%20%E4%B8%96%E7%95%8C%20%F0%9F%98%80");

    expect(Url.decodeComponent("")).toEqual({ kind: "ok", value: "" });
    expect(Url.decodeComponent("AZaz09-_.~")).toEqual({ kind: "ok", value: "AZaz09-_.~" });
    expect(Url.decodeComponent("a+b%20c%2Bd%2520")).toEqual({
      kind: "ok",
      value: "a+b c+d%20",
    });
    expect(Url.decodeComponent("hello%20%e4%b8%96%E7%95%8C%20%F0%9F%98%80!")).toEqual({
      kind: "ok",
      value: "hello 世界 😀!",
    });

    const samples = [
      "",
      "plain-text_1.2~3",
      "a+b=c&d/e?f#g h%",
      "日本語テスト",
      "emoji 😀🎉🚀",
      "mix/path?x=1+2&y=世界%20!",
    ];
    for (const s of samples) {
      expect(Url.decodeComponent(Url.encodeComponent(s))).toEqual({ kind: "ok", value: s });
    }

    const malformed = ["%", "%2", "%ZZ", "ok%2G", "prefix%E4%B8%ZZsuffix"];
    for (const bad of malformed) {
      const res = Url.decodeComponent(bad);
      expect(res.kind).toBe("err");
      if (res.kind === "err") {
        expect(res.error.input).toBe(bad);
        expect(res.error.message).toContain("malformed percent-escape");
      }
    }

    const invalidUtf8 = [
      "%80", // stray continuation byte
      "%C0%AF", // overlong 2-byte
      "%E0%80%AF", // overlong 3-byte
      "%F0%80%80%AF", // overlong 4-byte
      "%ED%A0%80", // UTF-16 high surrogate U+D800
      "%F4%90%80%80", // > U+10FFFF
      "%E3%81", // truncated 3-byte sequence
      "ok%E3%81tail", // truncated sequence followed by literal text
    ];
    for (const bad of invalidUtf8) {
      const res = Url.decodeComponent(bad);
      expect(res.kind).toBe("err");
      if (res.kind === "err") {
        expect(res.error.input).toBe(bad);
        expect(res.error.message).toContain("invalid UTF-8 percent-escape");
      }
    }
  });
});

describe("Stage 5B-1b: FakeNet and createFakeStd", () => {
  test("FakeNet implements Net & HttpClient, routes to fake servers/routes, logs requests, and cleans up via AsyncDisposable", async () => {
    const std = createFakeStd();
    const asCap: Capability = std.net;
    const asClient: HttpClient = std.http;
    const asNet: Net = std.net;
    expect(asCap.__triadCapability).toBe(true);
    expect(asClient.__triadHttpClient).toBe(true);
    expect(asNet.__triadNet).toBe(true);
    expect(std.http).toBe(std.net);

    let disposedUrl = "";
    {
      await using server = await (async (): Promise<HttpServer> => {
        const res = await std.net.serve({ port: 0 }, async (req) => {
          return {
            status: 201,
            headers: { "Content-Type": "application/json", "X-Echo-Path": req.path },
            body: JSON.stringify({
              method: req.method,
              url: req.url,
              path: req.path,
              query: req.query,
              hdr: req.headers["x-token"] ?? "",
              text: req.text(),
            }),
          };
        });
        expect(res.kind).toBe("ok");
        if (res.kind !== "ok") throw new Error(res.error.message);
        return res.value;
      })();

      disposedUrl = server.url;
      expect(server.host).toBe("127.0.0.1");
      expect(server.port).toBeGreaterThanOrEqual(10000);
      expect(std.net.activeServers()).toHaveLength(1);

      // Port collision on same explicit port fails with EADDRINUSE
      const conflict = await std.net.serve({ port: server.port }, () => ({ status: 200 }));
      expect(conflict.kind).toBe("err");
      if (conflict.kind === "err") expect(conflict.error.code).toBe("EADDRINUSE");

      // Dispatch & fetch route to active fake server
      const postRes = await std.http.fetch({
        url: `${server.url}/api/items?sort=asc`,
        method: "POST",
        headers: { "X-Token": "secret-123" },
        body: new Uint8Array([104, 105]), // "hi"
      });
      expect(postRes.kind).toBe("ok");
      if (postRes.kind === "ok") {
        expect(postRes.value.status).toBe(201);
        expect(postRes.value.headers["content-type"]).toBe("application/json");
        expect(postRes.value.headers["x-echo-path"]).toBe("/api/items");
        expect(Json.parse(postRes.value.text())).toEqual({
          kind: "ok",
          value: {
            method: "POST",
            url: "/api/items?sort=asc",
            path: "/api/items",
            query: "sort=asc",
            hdr: "secret-123",
            text: "hi",
          },
        });
      }

      const directDispatch = await std.net.dispatch(`${server.url}/ping`);
      expect(directDispatch.kind).toBe("ok");
      if (directDispatch.kind === "ok") {
        expect(directDispatch.value.status).toBe(201);
      }

      await server.close(); // idempotent after await using block exits
    }

    expect(std.net.activeServers()).toHaveLength(0);
    const afterClose = await std.http.fetch(`${disposedUrl}/after`);
    expect(afterClose.kind).toBe("err");
    if (afterClose.kind === "err") {
      expect(afterClose.error.code).toBe("ECONNREFUSED");
    }

    // Route table + fallback handler + request log + Trap propagation
    const fakeNet = new FakeNet({
      routes: {
        "GET /api/preset": { status: 200, body: '{"wave":"saw"}' },
        "POST /api/preset": (req) => ({ status: 202, body: req.body }),
      },
      onFetch: (req) => ({ status: 404, body: `unmatched:${req.path}` }),
    });
    const r1 = await fakeNet.fetch("/api/preset");
    expect(r1.kind).toBe("ok");
    if (r1.kind === "ok") expect(r1.value.text()).toBe('{"wave":"saw"}');

    const r2 = await fakeNet.fetch({
      url: "/api/preset",
      method: "POST",
      body: new Uint8Array([1, 2, 3]),
    });
    expect(r2.kind).toBe("ok");
    if (r2.kind === "ok") {
      expect(r2.value.status).toBe(202);
      expect(r2.value.body).toEqual(new Uint8Array([1, 2, 3]));
    }

    const r3 = await fakeNet.fetch("/unknown");
    expect(r3.kind).toBe("ok");
    if (r3.kind === "ok") {
      expect(r3.value.status).toBe(404);
      expect(r3.value.text()).toBe("unmatched:/unknown");
    }
    expect(fakeNet.requests).toHaveLength(3);

    // Invalid request validation
    const emptyUrl = await fakeNet.fetch("");
    expect(emptyUrl.kind).toBe("err");
    if (emptyUrl.kind === "err") expect(emptyUrl.error.code).toBe("EINVAL");

    const badTimeout = await fakeNet.fetch({ url: "/x", timeoutMs: -1 });
    expect(badTimeout.kind).toBe("err");
    if (badTimeout.kind === "err") expect(badTimeout.error.code).toBe("EINVAL");

    const getWithBody = await fakeNet.fetch({ url: "/x", method: "GET", body: "bad" });
    expect(getWithBody.kind).toBe("err");
    if (getWithBody.kind === "err") expect(getWithBody.error.code).toBe("EINVAL");

    // Ordinary Error -> Result.err, Trap -> ALWAYS rethrown
    fakeNet.route("/err", () => {
      throw new Error("boom");
    });
    const errRes = await fakeNet.fetch("/err");
    expect(errRes.kind).toBe("err");
    if (errRes.kind === "err") expect(errRes.error.message).toBe("boom");

    fakeNet.route("/trap", () => {
      throw new Trap("T006", "trap inside fake route");
    });
    await expect(fakeNet.fetch("/trap")).rejects.toThrow(Trap);
  });

  test("FakeNet normalizes IPv6 brackets across serve/#findServer/#isPortInUse and enforces ephemeral port <= 65535", async () => {
    const net = new FakeNet();

    // Unbracketed "::1" serve -> bracketed URL roundtrip & collision against "[::1]"
    const srvRes = await net.serve({ host: "::1", port: 0 }, (req) => ({
      status: 200,
      body: `ipv6:${req.path}`,
    }));
    expect(srvRes.kind).toBe("ok");
    if (srvRes.kind !== "ok") throw new Error(srvRes.error.message);
    const srv = srvRes.value;
    try {
      expect(srv.url).toBe(`http://[::1]:${srv.port}`);
      const got = await net.fetch(`${srv.url}/hello`);
      expect(got.kind).toBe("ok");
      if (got.kind === "ok") {
        expect(got.value.status).toBe(200);
        expect(got.value.text()).toBe("ipv6:/hello");
      }

      // Bracketed "[::1]" on the same port must collide with EADDRINUSE
      const conflict = await net.serve({ host: "[::1]", port: srv.port }, () => ({ status: 200 }));
      expect(conflict.kind).toBe("err");
      if (conflict.kind === "err") expect(conflict.error.code).toBe("EADDRINUSE");
    } finally {
      await srv.close();
    }

    // Bracketed uppercase "[FE80::1]" serve -> lowercase normalized lookup & wildcard "[::]"
    const upperRes = await net.serve({ host: "[FE80::1]", port: 8081 }, (req) => ({
      status: 200,
      body: `upper:${req.path}`,
    }));
    expect(upperRes.kind).toBe("ok");
    if (upperRes.kind !== "ok") throw new Error(upperRes.error.message);
    try {
      const r = await net.fetch("http://[fe80::1]:8081/ping");
      expect(r.kind).toBe("ok");
      if (r.kind === "ok") expect(r.value.text()).toBe("upper:/ping");
    } finally {
      await upperRes.value.close();
    }

    const wildRes = await net.serve({ host: "[::]", port: 8082 }, (req) => ({
      status: 200,
      body: `wild:${req.path}`,
    }));
    expect(wildRes.kind).toBe("ok");
    if (wildRes.kind !== "ok") throw new Error(wildRes.error.message);
    try {
      const r = await net.fetch("http://[::1]:8082/any");
      expect(r.kind).toBe("ok");
      if (r.kind === "ok") expect(r.value.text()).toBe("wild:/any");
      const conflictWild = await net.serve({ host: "::1", port: 8082 }, () => ({ status: 200 }));
      expect(conflictWild.kind).toBe("err");
      if (conflictWild.kind === "err") expect(conflictWild.error.code).toBe("EADDRINUSE");
    } finally {
      await wildRes.value.close();
    }

    // Empty bracket host "[]" -> EINVAL
    const emptyBracket = await net.serve({ host: "[]" }, () => ({ status: 200 }));
    expect(emptyBracket.kind).toBe("err");
    if (emptyBracket.kind === "err") expect(emptyBracket.error.code).toBe("EINVAL");

    // Ephemeral port allocation stops at 65535 and never overflows to 65536
    const ephNet = new FakeNet();
    let lastPort = 0;
    for (let port = 10000; port <= 65535; port += 1) {
      const r = await ephNet.serve({ port: 0 }, () => ({ status: 200 }));
      expect(r.kind).toBe("ok");
      if (r.kind !== "ok") break;
      lastPort = r.value.port;
      await r.value.close();
    }
    expect(lastPort).toBe(65535);
    const overflow = await ephNet.serve({ port: 0 }, () => ({ status: 200 }));
    expect(overflow.kind).toBe("err");
    if (overflow.kind === "err") expect(overflow.error.code).toBe("EADDRINUSE");
  });
});

describe("Stage 5B-1b: @kw4r3n/triad-std/node HttpClient and Net", () => {
  test("createNodeHttpClient and createNodeNet validate Js capability with T003", () => {
    const badJs = { __triadCapability: true, __triadJs: false } as unknown as Js;
    expectTrapCode(() => createNodeHttpClient(badJs), "T003");
    expectTrapCode(() => createNodeNet(badJs), "T003");
    expectTrapCode(() => createNodeStd({ js: badJs }), "T003");
  });

  test("real createNodeNet serves string/Uint8Array bodies, handles Keep-Alive await using close instantly, and returns IoError on failures", async () => {
    const js = createHostJs();
    const std: NodeStdCaps = createNodeStd({ js });
    const client = createNodeHttpClient(js);

    let closedUrl = "";
    const agent = new HttpAgent({ keepAlive: true, maxSockets: 4 });
    try {
      await using server = await (async (): Promise<HttpServer> => {
        const res = await std.net.serve({ port: 0 }, async (req): Promise<HttpResponseInit> => {
          if (req.path === "/echo-bin") {
            return {
              status: 200,
              headers: { "Content-Type": "application/octet-stream", "X-Query": req.query },
              body: req.body,
            };
          }
          if (req.path === "/slow") {
            await std.clock.sleep(250);
            return { status: 200, body: "late" };
          }
          return {
            status: 200,
            headers: { "Content-Type": "text/plain; charset=utf-8", "X-Custom": "Val" },
            body: `${req.method}:${req.path}:${req.query}:${req.headers["x-client"] ?? ""}:${req.text()}`,
          };
        });
        expect(res.kind).toBe("ok");
        if (res.kind !== "ok") throw new Error(res.error.message);
        return res.value;
      })();

      closedUrl = server.url;
      expect(server.host).toBe("127.0.0.1");
      expect(server.port).toBeGreaterThan(0);

      // String body & query/header normalization
      const getRes = await std.http.fetch({
        url: `${server.url}/hello?a=1&b=two`,
        headers: { "X-Client": "triad" },
      });
      expect(getRes.kind).toBe("ok");
      if (getRes.kind === "ok") {
        expect(getRes.value.status).toBe(200);
        expect(getRes.value.headers["x-custom"]).toBe("Val");
        expect(Buffer.isBuffer(getRes.value.body)).toBe(false);
        expect(getRes.value.body).toBeInstanceOf(Uint8Array);
        expect(getRes.value.text()).toBe("GET:/hello:a=1&b=two:triad:");
      }

      // Binary Uint8Array roundtrip
      const payload = new Uint8Array([0, 1, 127, 128, 255]);
      const binRes = await client.fetch({
        url: `${server.url}/echo-bin?raw=1`,
        method: "POST",
        body: payload,
      });
      expect(binRes.kind).toBe("ok");
      if (binRes.kind === "ok") {
        expect(binRes.value.status).toBe(200);
        expect(binRes.value.headers["x-query"]).toBe("raw=1");
        expect(binRes.value.body).toEqual(payload);
        expect(Buffer.isBuffer(binRes.value.body)).toBe(false);
      }

      // Open a persistent HTTP/1.1 Keep-Alive connection via node:http.Agent
      // and verify await using closes promptly without waiting 5s Keep-Alive timeout.
      const keepAliveBody = await new Promise<string>((resolve, reject) => {
        import("node:http").then(({ request }) => {
          const req = request(`${server.url}/ka`, { agent }, (resp) => {
            const chunks: Buffer[] = [];
            resp.on("data", (c: Buffer) => chunks.push(c));
            resp.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
          });
          req.on("error", reject);
          req.end();
        }, reject);
      });
      expect(keepAliveBody).toBe("GET:/ka:::");

      // Port collision on same bound port -> EADDRINUSE
      const conflict = await std.net.serve({ host: server.host, port: server.port }, () => ({
        status: 200,
      }));
      expect(conflict.kind).toBe("err");
      if (conflict.kind === "err") {
        expect(conflict.error.code).toBe("EADDRINUSE");
      }

      // Timeout returns Result.err(ETIMEDOUT)
      const timedOut = await std.http.fetch({
        url: `${server.url}/slow`,
        timeoutMs: 25,
      });
      expect(timedOut.kind).toBe("err");
      if (timedOut.kind === "err") {
        expect(timedOut.error.code).toBe("ETIMEDOUT");
      }

      // Time closing inside await using exit
      const tStart = Date.now();
      await server.close();
      await server.close(); // idempotent
      expect(Date.now() - tStart).toBeLessThan(1000);
    } finally {
      agent.destroy();
    }

    // Closed server fetch -> Result.err(IoError)
    const closedRes = await std.http.fetch(closedUrl);
    expect(closedRes.kind).toBe("err");
    if (closedRes.kind === "err") {
      expect(closedRes.error.code.length).toBeGreaterThan(0);
    }

    // Invalid serve opts -> EINVAL
    const badPort = await std.net.serve({ port: 70000 }, () => ({ status: 200 }));
    expect(badPort.kind).toBe("err");
    if (badPort.kind === "err") expect(badPort.error.code).toBe("EINVAL");

    // Trap inside global fetch MUST rethrow instead of becoming Result.err
    const origFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Trap("T006", "trap inside node fetch");
    }) as typeof globalThis.fetch;
    try {
      await expect(client.fetch("http://127.0.0.1:1/")).rejects.toThrow(Trap);
    } finally {
      globalThis.fetch = origFetch;
    }

    // UTF-8 multibyte request body decoding via Buffer in createNodeNet().serve()
    {
      await using utf8Server = await (async (): Promise<HttpServer> => {
        const res = await std.net.serve({ port: 0 }, (req): HttpResponseInit => ({
          status: 200,
          body: `echo:${req.text()}`,
        }));
        expect(res.kind).toBe("ok");
        if (res.kind !== "ok") throw new Error(res.error.message);
        return res.value;
      })();
      const utf8Payload = "\uFEFFhello 世界 😀";
      const utf8Res = await std.http.fetch({
        url: `${utf8Server.url}/utf8`,
        method: "POST",
        body: utf8Payload,
      });
      expect(utf8Res.kind).toBe("ok");
      if (utf8Res.kind === "ok") {
        expect(utf8Res.value.text()).toBe(`echo:${utf8Payload}`);
      }
    }
  });

  test("createNodeNet().serve() destroys client HTTP socket before rethrowing Trap from handler", () => {
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { Trap, isTrap } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "packages/core/src/index.ts")).href)};
import { createHostJs } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "packages/core/src/internal.ts")).href)};
import { createNodeNet } from ${JSON.stringify(pathToFileURL(join(STD_SRC_DIR, "node.ts")).href)};

const traps = [];
process.on("unhandledRejection", (reason) => {
  if (isTrap(reason)) traps.push(reason.code);
});

const net = createNodeNet(createHostJs());
const srvRes = await net.serve({ port: 0 }, () => {
  throw new Trap("T006", "handler trap");
});
if (srvRes.kind !== "ok") throw new Error(srvRes.error.message);
const srv = srvRes.value;
try {
  const t0 = Date.now();
  const res = await net.fetch({ url: srv.url + "/boom", timeoutMs: 5000 });
  const elapsedMs = Date.now() - t0;
  await new Promise((r) => setTimeout(r, 20));
  console.log(JSON.stringify({ kind: res.kind, code: res.kind === "err" ? res.error.code : "", elapsedMs, traps }));
} finally {
  await srv.close();
}
`,
      ],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(child.status, `stderr=${child.stderr}\nstdout=${child.stdout}`).toBe(0);
    const parsed = JSON.parse(child.stdout.trim()) as {
      kind: string;
      code: string;
      elapsedMs: number;
      traps: string[];
    };
    expect(parsed.kind).toBe("err");
    expect(parsed.code).not.toBe("ETIMEDOUT");
    expect(parsed.elapsedMs).toBeLessThan(2000);
    expect(parsed.traps).toEqual(["T006"]);
  });
});

describe("Stage 5B-1b: @kw4r3n/triad-std/browser with mocked globalThis", () => {
  test("createBrowserStd wires clock, random, log, http (without fs/proc/net), validates Js, and rethrows Traps", async () => {
    const badJs = { __triadCapability: true, __triadJs: false } as unknown as Js;
    expectTrapCode(() => createBrowserClock(badJs), "T003");
    expectTrapCode(() => createBrowserRandom(badJs), "T003");
    expectTrapCode(() => createBrowserLog(badJs), "T003");
    expectTrapCode(() => createBrowserHttpClient(badJs), "T003");
    expectTrapCode(() => createBrowserStd({ js: badJs }), "T003");
    expectTrapCode(() => createBrowserStd(null as unknown as { readonly js: Js }), "T003");

    const g = globalThis as Record<string, unknown>;
    const origPerfDesc = Object.getOwnPropertyDescriptor(g, "performance");
    const origCryptoDesc = Object.getOwnPropertyDescriptor(g, "crypto");
    const origConsoleDesc = Object.getOwnPropertyDescriptor(g, "console");
    const origFetchDesc = Object.getOwnPropertyDescriptor(g, "fetch");

    const logged: { level: string; msg: string }[] = [];
    const fetchCalls: { url: string; init?: unknown }[] = [];
    let randCounter = 1;

    try {
      Object.defineProperty(g, "performance", {
        configurable: true,
        writable: true,
        value: { now: () => 4321.5 },
      });
      Object.defineProperty(g, "crypto", {
        configurable: true,
        writable: true,
        value: {
          getRandomValues(arr: Uint8Array) {
            for (let i = 0; i < arr.length; i += 1) {
              arr[i] = (randCounter + i) & 0xff;
            }
            randCounter += 1;
            return arr;
          },
        },
      });
      Object.defineProperty(g, "console", {
        configurable: true,
        writable: true,
        value: {
          info: (msg: string) => logged.push({ level: "info", msg }),
          warn: (msg: string) => logged.push({ level: "warn", msg }),
          error: (msg: string) => logged.push({ level: "error", msg }),
        },
      });
      Object.defineProperty(g, "fetch", {
        configurable: true,
        writable: true,
        value: async (url: string, init?: unknown) => {
          fetchCalls.push({ url, init });
          if (url === "/trap") {
            throw new Trap("T006", "trap inside browser fetch");
          }
          if (url === "/fail") {
            throw new Error("offline");
          }
          if (url === "/slow") {
            const sig = (init as { signal?: { aborted?: boolean; addEventListener?: unknown } })
              ?.signal;
            await new Promise((resolve) => setTimeout(resolve, 100));
            if (sig?.aborted) {
              const err = new Error("Aborted");
              err.name = "AbortError";
              throw err;
            }
          }
          const payload = new Uint8Array([111, 107]); // "ok"
          return {
            status: 200,
            headers: {
              forEach(cb: (value: string, key: string) => void) {
                cb("text/plain", "Content-Type");
                cb("1", "X-Browser");
              },
            },
            async arrayBuffer() {
              return payload.buffer.slice(0);
            },
          };
        },
      });

      const std: BrowserStdCaps = createBrowserStd({ js: createHostJs() });
      expect("fs" in std).toBe(false);
      expect("proc" in std).toBe(false);
      expect("net" in std).toBe(false);

      const beforeWall = Date.now();
      const wall = std.clock.nowMs();
      const afterWall = Date.now();
      expect(wall).toBeGreaterThanOrEqual(beforeWall);
      expect(wall).toBeLessThanOrEqual(afterWall);
      expect(std.clock.monotonicMs()).toBe(4321.5);
      await std.clock.sleep(1);

      const u = std.random.nextU32();
      expect(Number.isInteger(u)).toBe(true);
      const f = std.random.nextF64();
      expect(f).toBeGreaterThanOrEqual(0);
      expect(f).toBeLessThan(1);
      // Large fillBytes (> 65536) exercises browser crypto chunking
      const big = new Uint8Array(70_000);
      std.random.fillBytes(big);
      expect(big[0]).not.toBe(0);
      expect(big[69_999]).toBe((big[69_999 - 65_536]! + 1) & 0xff);

      std.log.info("b-info");
      std.log.warn("b-warn");
      std.log.error("b-err");
      expect(logged).toEqual([
        { level: "info", msg: "b-info" },
        { level: "warn", msg: "b-warn" },
        { level: "error", msg: "b-err" },
      ]);

      const okResp: HttpResponse | undefined = await (async () => {
        const res = await std.http.fetch({
          url: "/api/preset",
          method: "POST",
          headers: { "X-Req": "1" },
          body: "hello",
        });
        expect(res.kind).toBe("ok");
        return res.kind === "ok" ? res.value : undefined;
      })();
      expect(okResp?.status).toBe(200);
      expect(okResp?.headers).toEqual({ "content-type": "text/plain", "x-browser": "1" });
      expect(okResp?.text()).toBe("ok");
      expect(fetchCalls).toHaveLength(1);

      // Fallback to pure-JS decodeUtf8 when globalThis.TextDecoder is absent
      const origTdDesc = Object.getOwnPropertyDescriptor(g, "TextDecoder");
      try {
        Object.defineProperty(g, "TextDecoder", {
          configurable: true,
          writable: true,
          value: undefined,
        });
        expect(okResp?.text()).toBe("ok");
      } finally {
        if (origTdDesc) Object.defineProperty(g, "TextDecoder", origTdDesc);
        else delete g["TextDecoder"];
      }

      const failRes = await std.http.fetch("/fail");
      expect(failRes.kind).toBe("err");
      if (failRes.kind === "err") expect(failRes.error.message).toBe("offline");

      const slowRes = await std.http.fetch({ url: "/slow", timeoutMs: 10 });
      expect(slowRes.kind).toBe("err");
      if (slowRes.kind === "err") expect(slowRes.error.code).toBe("ETIMEDOUT");

      await expect(std.http.fetch("/trap")).rejects.toThrow(Trap);
    } finally {
      const restore = (key: string, desc: PropertyDescriptor | undefined): void => {
        if (desc) Object.defineProperty(g, key, desc);
        else delete g[key];
      };
      restore("performance", origPerfDesc);
      restore("crypto", origCryptoDesc);
      restore("console", origConsoleDesc);
      restore("fetch", origFetchDesc);
    }
  });
});

describe("Stage 5B-1b: @kw4r3n/triad-std/detmath JS + TriadScript C/Wasm parity", () => {
  test("detmath functions match IEEE-754 special values and precision in JS", () => {
    expect(Number.isNaN(detmath.sin(Number.NaN))).toBe(true);
    expect(Number.isNaN(detmath.sin(Number.POSITIVE_INFINITY))).toBe(true);
    expect(Number.isNaN(detmath.cos(Number.NEGATIVE_INFINITY))).toBe(true);
    expect(Number.isNaN(detmath.tan(Number.NaN))).toBe(true);
    expect(detmath.sin(0)).toBe(0);
    expect(Object.is(detmath.sin(-0), -0)).toBe(true);
    expect(detmath.cos(0)).toBe(1);
    expect(detmath.tan(0)).toBe(0);

    // Payne-Hanek large trig arguments
    expect(Math.abs(detmath.sin(1e20) - Math.sin(1e20))).toBeLessThan(1e-12);
    expect(Math.abs(detmath.cos(1e20) - Math.cos(1e20))).toBeLessThan(1e-12);

    expect(detmath.exp(0)).toBe(1);
    expect(detmath.exp(Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
    expect(detmath.exp(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(Number.isNaN(detmath.exp(Number.NaN))).toBe(true);

    expect(detmath.log(1)).toBe(0);
    expect(detmath.log(0)).toBe(Number.NEGATIVE_INFINITY);
    expect(Number.isNaN(detmath.log(-1))).toBe(true);
    expect(detmath.log10(1000)).toBeCloseTo(3, 15);
    expect(detmath.log10(0)).toBe(Number.NEGATIVE_INFINITY);
    expect(Number.isNaN(detmath.log10(-0.5))).toBe(true);

    expect(detmath.atan(0)).toBe(0);
    expect(detmath.atan2(0, -1)).toBeCloseTo(Math.PI, 15);
    expect(Object.is(detmath.atan2(-0, 1), -0)).toBe(true);
    expect(detmath.atan2(1, 0)).toBeCloseTo(Math.PI / 2, 15);

    expect(detmath.tanh(0)).toBe(0);
    expect(Object.is(detmath.tanh(-0), -0)).toBe(true);
    expect(detmath.tanh(Number.POSITIVE_INFINITY)).toBe(1);
    expect(detmath.tanh(Number.NEGATIVE_INFINITY)).toBe(-1);
    expect(Math.abs(detmath.tanh(0.5) - Math.tanh(0.5))).toBeLessThan(1e-15);

    // Accuracy sweep across |x| < 1 tanh, kernelCos [0.3, 0.78125], remPio2Medium, and subnormal frexpParts
    const f64View = new Float64Array(2);
    const u64View = new BigUint64Array(f64View.buffer);
    const ulpDiff = (a: number, b: number): bigint => {
      if (a === b) return 0n;
      f64View[0] = a;
      f64View[1] = b;
      const toOrdered = (bits: bigint): bigint =>
        (bits & 0x8000_0000_0000_0000n) !== 0n ? ~bits : bits | 0x8000_0000_0000_0000n;
      const oa = toOrdered(u64View[0]!);
      const ob = toOrdered(u64View[1]!);
      return oa >= ob ? oa - ob : ob - oa;
    };
    for (let i = -200; i <= 200; i += 1) {
      const x = i * 0.005;
      expect(ulpDiff(detmath.tanh(x), Math.tanh(x))).toBeLessThanOrEqual(2n);
    }
    for (let i = 0; i <= 200; i += 1) {
      const x = 0.25 + i * 0.003;
      expect(ulpDiff(detmath.cos(x), Math.cos(x))).toBeLessThanOrEqual(2n);
    }
    for (const x of [
      Math.PI / 2 - 1e-7,
      Math.PI - 1e-9,
      100 * Math.PI + 1e-10,
      100000 * Math.PI - 1e-10,
      1647100.5,
    ]) {
      expect(Math.abs(detmath.sin(x) - Math.sin(x))).toBeLessThan(1e-12);
      expect(Math.abs(detmath.cos(x) - Math.cos(x))).toBeLessThan(1e-12);
    }
    expect(Math.abs(detmath.log(Number.MIN_VALUE) - Math.log(Number.MIN_VALUE))).toBeLessThan(1e-12);
    expect(Math.abs(detmath.atan2(Number.MIN_VALUE, Number.MIN_VALUE * 2) - Math.atan2(Number.MIN_VALUE, Number.MIN_VALUE * 2))).toBeLessThan(1e-12);

    expect(detmath.pow(2, 10)).toBe(1024);
    expect(detmath.pow(-2, 3)).toBe(-8);
    expect(Number.isNaN(detmath.pow(-2, 0.5))).toBe(true);
    expect(Number.isNaN(detmath.pow(1, Number.NaN))).toBe(true);
    expect(detmath.pow(Number.NaN, 0)).toBe(1);
    expect(Number.isNaN(detmath.pow(1, Number.POSITIVE_INFINITY))).toBe(true);
    expect(Object.is(detmath.pow(-0, 3), -0)).toBe(true);
    expect(detmath.pow(-0, -3)).toBe(Number.NEGATIVE_INFINITY);
  });

  test("detmath.ts passes TriadScript strict/rt check (zero E2004/E2007/E4xxx) and matches across C and Wasm backends", async () => {
    const dir = makeTempDir("triad-detmath-rt-");
    writeStrictConfig(dir, {
      paths: {
        "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY],
      },
    });
    const localDetmath = join(dir, "detmath.ts");
    writeFileSync(localDetmath, readFileSync(join(STD_SRC_DIR, "detmath.ts"), "utf8"), "utf8");

    const detCheck = checkFile(localDetmath);
    expect(detCheck.diagnostics).toEqual([]);

    const testEntry = join(dir, "detmath_parity.ts");
    writeFileSync(
      testEntry,
      `import { test, type f64, type Test } from "@kw4r3n/triad-core";
import { atan, atan2, cos, exp, log, log10, pow, sin, tanh, tan } from "./detmath.ts";

function rtMix(x: f64, y: f64): f64 {
  "use rt";
  return sin(x) + cos(x) + tan(0.5) + atan(y) + atan2(y, x) + exp(0.25) + log(2.0) + log10(100.0) + pow(2.0, 3.0) + tanh(0.5);
}

function rtLargeTrig(x: f64): f64 {
  "use rt";
  return sin(x) + cos(x);
}

test("detmath C/Wasm parity and IEEE-754 edge cases", (t: Test) => {
  const m = rtMix(1.25, -0.75);
  t.ok(Math.abs(m - ${detmath.sin(1.25) + detmath.cos(1.25) + detmath.tan(0.5) + detmath.atan(-0.75) + detmath.atan2(-0.75, 1.25) + detmath.exp(0.25) + detmath.log(2) + detmath.log10(100) + detmath.pow(2, 3) + detmath.tanh(0.5)}) < 1e-12);
  t.ok(Math.abs(rtLargeTrig(1e20) - ${detmath.sin(1e20) + detmath.cos(1e20)}) < 1e-12);
  t.ok(Math.abs(rtLargeTrig(1e100) - ${detmath.sin(1e100) + detmath.cos(1e100)}) < 1e-12);
  t.ok(Number.isNaN(sin(Number.NaN)));
  t.ok(Number.isNaN(sin(Number.POSITIVE_INFINITY)));
  t.ok(Number.isNaN(log(-1)));
  t.eq(log(0), Number.NEGATIVE_INFINITY);
  t.eq(log10(0), Number.NEGATIVE_INFINITY);
  t.eq(exp(Number.NEGATIVE_INFINITY), 0);
  t.eq(exp(Number.POSITIVE_INFINITY), Number.POSITIVE_INFINITY);
  t.eq(pow(-2, 3), -8);
  t.ok(Number.isNaN(pow(-2, 0.5)));
  t.ok(Number.isNaN(pow(1, Number.NaN)));
  t.eq(pow(Number.NaN, 0), 1);
  t.eq(pow(-0, -3), Number.NEGATIVE_INFINITY);
  t.eq(atan2(0, -1), ${detmath.atan2(0, -1)});
  t.eq(tanh(Number.POSITIVE_INFINITY), 1);
  t.eq(tanh(Number.NEGATIVE_INFINITY), -1);
});
`,
      "utf8",
    );

    expect(checkFile(testEntry).diagnostics).toEqual([]);
    const runRes = await runTestFile(testEntry, {
      session: getSession(),
      backend: "both",
      nativeOptions: { cacheDir: join(dir, "c-cache") },
      wasmOptions: { cacheDir: join(dir, "w-cache") },
    });
    expect(runRes.diagnostics).toEqual([]);
    expect(runRes.results).toEqual([
      { name: "detmath C/Wasm parity and IEEE-754 edge cases", ok: true },
    ]);
  }, 30_000);

  test("Url module passes TriadScript check cleanly and HttpClient/Net enforce capability invariants (E4006/E5002/E5003/E6002)", () => {
    const dir = makeTempDir("triad-5b-cap-");
    writeStrictConfig(dir, {
      paths: {
        "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY],
        "@kw4r3n/triad-std": [join(STD_SRC_DIR, "index.ts")],
      },
    });
    for (const f of ["types.ts", "shared.ts", "utf8.ts", "url.ts"]) {
      writeFileSync(join(dir, f), readFileSync(join(STD_SRC_DIR, f), "utf8"), "utf8");
    }
    const localUrl = join(dir, "url.ts");
    expect(checkFile(localUrl).diagnostics).toEqual([]);

    const capFile = join(dir, "net_caps.ts");
    writeFileSync(
      capFile,
      `import { Result, requires } from "@kw4r3n/triad-core";
import { FakeNet, type HttpClient, type Net } from "@kw4r3n/triad-std";

const TOP_NET: Net = new FakeNet();
void TOP_NET;

export async function badRt(http: HttpClient): Promise<number> {
  "use rt";
  const r = await http.fetch("http://127.0.0.1/");
  return r.kind === "ok" ? r.value.status : 0;
}

export function badContract(net: Net): boolean {
  requires(net.__triadNet);
  return true;
}

export function badForge(): HttpClient {
  return {
    __triadCapability: true,
    __triadHttpClient: true,
    fetch: async () => Result.err({ code: "E", message: "m" }),
  };
}
`,
      "utf8",
    );
    const codes = checkFile(capFile).diagnostics.map((d) => d.code);
    expect(codes).toContain("E5002");
    expect(codes).toContain("E4006");
    expect(codes).toContain("E6002");
    expect(codes).toContain("E5003");
  });
});

describe("Stage 5B-1b: tsc --noEmit with types:[] and exactOptionalPropertyTypes:true", () => {
  test("typechecks standalone NodeNext and Bundler projects importing @kw4r3n/triad-std, @kw4r3n/triad-std/node, @kw4r3n/triad-std/browser, and @kw4r3n/triad-std/detmath", () => {
    const dir = makeTempDir("triad-5b-tsc-");
    const triadScope = join(dir, "node_modules", "@kw4r3n");
    mkdirSync(triadScope, { recursive: true });
    symlinkSync(join(REPO_ROOT, "packages", "core"), join(triadScope, "triad-core"), "dir");
    symlinkSync(join(REPO_ROOT, "packages", "std"), join(triadScope, "triad-std"), "dir");

    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "triad-5b-tsc-fixture", private: true, type: "module" }, null, 2),
      "utf8",
    );

    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2024",
            lib: ["ES2024", "ESNext.Disposable"],
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            noUncheckedIndexedAccess: true,
            exactOptionalPropertyTypes: true,
            allowImportingTsExtensions: true,
            verbatimModuleSyntax: true,
            noEmit: true,
            types: [],
          },
          include: ["./app.ts"],
        },
        null,
        2,
      ),
      "utf8",
    );

    writeFileSync(
      join(dir, "tsconfig.bundler.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2024",
            lib: ["ES2024", "ESNext.Disposable"],
            module: "ESNext",
            moduleResolution: "Bundler",
            strict: true,
            noUncheckedIndexedAccess: true,
            exactOptionalPropertyTypes: true,
            allowImportingTsExtensions: true,
            verbatimModuleSyntax: true,
            noEmit: true,
            types: [],
            paths: {
              "@kw4r3n/triad-core": [join(REPO_ROOT, "packages", "core", "src", "index.ts")],
              "@kw4r3n/triad-std": [join(STD_SRC_DIR, "index.ts")],
              "@kw4r3n/triad-std/node": [join(STD_SRC_DIR, "node.d.ts")],
              "@kw4r3n/triad-std/browser": [join(STD_SRC_DIR, "browser.d.ts")],
              "@kw4r3n/triad-std/detmath": [join(STD_SRC_DIR, "detmath.ts")],
            },
          },
          include: ["./app.ts"],
        },
        null,
        2,
      ),
      "utf8",
    );

    writeFileSync(
      join(dir, "app.ts"),
      `import { type Capability, type Js, type Result, type f64 } from "@kw4r3n/triad-core";
import {
  FakeNet,
  Url,
  createFakeStd,
  type FakeStdCaps,
  type HttpBody,
  type HttpClient,
  type HttpHandler,
  type HttpHeaders,
  type HttpMethod,
  type HttpRequest,
  type HttpResponse,
  type HttpResponseInit,
  type HttpServer,
  type IncomingHttpRequest,
  type IoError,
  type Net,
  type ServeOptions,
  type UrlError,
  type UrlParts,
} from "@kw4r3n/triad-std";
import {
  createNodeHttpClient,
  createNodeNet,
  createNodeStd,
  type NodeStdCaps,
} from "@kw4r3n/triad-std/node";
import {
  createBrowserClock,
  createBrowserHttpClient,
  createBrowserLog,
  createBrowserRandom,
  createBrowserStd,
  type BrowserStdCaps,
} from "@kw4r3n/triad-std/browser";
import {
  atan,
  atan2,
  cos,
  exp,
  log,
  log10,
  pow,
  sin,
  tan,
  tanh,
} from "@kw4r3n/triad-std/detmath";

export function useAll(js: Js): void {
  const stdNode: NodeStdCaps = createNodeStd({ js });
  const stdBrowser: BrowserStdCaps = createBrowserStd({ js });
  const stdFake: FakeStdCaps = createFakeStd();
  const cap1: Capability = stdNode.net;
  const cap2: Capability = stdBrowser.http;
  const client1: HttpClient = createNodeHttpClient(js);
  const net1: Net = createNodeNet(js);
  const client2: HttpClient = createBrowserHttpClient(js);
  const fakeNet: FakeNet = stdFake.net;
  void cap1;
  void cap2;
  void client1;
  void net1;
  void client2;
  void fakeNet;

  const bClock = createBrowserClock(js);
  const bRand = createBrowserRandom(js);
  const bLog = createBrowserLog(js);
  bLog.info(String(bClock.nowMs() + bRand.nextF64()));

  const parsed: Result<UrlParts, UrlError> = Url.parse("https://example.com:8080/p?k=v#h");
  if (parsed.kind === "ok") {
    const s: string = Url.format(parsed.value);
    void s;
  }
  const q: Record<string, string> = Url.parseQuery("a=1");
  const qs: string = Url.formatQuery(q);
  const enc: string = Url.encodeComponent("a b");
  const dec: Result<string, UrlError> = Url.decodeComponent(enc);
  void qs;
  void dec;

  const method: HttpMethod = "POST";
  const headers: HttpHeaders = { "content-type": "text/plain" };
  const body: HttpBody = "hello";
  const req: HttpRequest = { url: "https://example.com/p", method, headers, body, timeoutMs: 100 };
  const pResp: Promise<Result<HttpResponse, IoError>> = stdBrowser.http.fetch(req);
  void pResp;
  const fsBytes = stdFake.fs.readBytes("/missing");
  if (fsBytes.kind === "ok") {
    const ab: Uint8Array<ArrayBuffer> = fsBytes.value;
    void ab;
  }

  const handler: HttpHandler = (inc: IncomingHttpRequest): HttpResponseInit => {
    const reqBody: Uint8Array<ArrayBuffer> = inc.body;
    void reqBody;
    return {
      status: 200,
      headers: inc.headers,
      body: inc.text(),
    };
  };
  const serveOpts: ServeOptions = { host: "127.0.0.1", port: 0 };
  const pSrv: Promise<Result<HttpServer, IoError>> = stdNode.net.serve(serveOpts, handler);
  void pSrv;

  const mathVal: f64 =
    sin(1) + cos(1) + tan(0.5) + atan(1) + atan2(1, 2) + exp(1) + log(2) + log10(10) + pow(2, 3) + tanh(0.5);
  void mathVal;
}
`,
      "utf8",
    );

    const tscBin = join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
    for (const cfg of ["tsconfig.json", "tsconfig.bundler.json"]) {
      const res = spawnSync(process.execPath, [tscBin, "-p", join(dir, cfg), "--noEmit"], {
        encoding: "utf8",
      });
      if (res.status !== 0) {
        throw new Error(
          `tsc --noEmit (${cfg}) failed (status=${res.status}):\n${res.stdout}\n${res.stderr}`,
        );
      }
      expect(res.status).toBe(0);
    }

    // Confirm BrowserStdCaps statically excludes Fs, Proc, and Net.serve
    const badBrowserFile = join(dir, "bad_browser.ts");
    writeFileSync(
      badBrowserFile,
      `import type { BrowserStdCaps } from "@kw4r3n/triad-std/browser";
export function bad(b: BrowserStdCaps): void {
  // @ts-expect-error BrowserStdCaps has no fs
  void b.fs;
  // @ts-expect-error BrowserStdCaps has no proc
  void b.proc;
  // @ts-expect-error BrowserStdCaps has no net
  void b.net;
  // @ts-expect-error HttpClient has no serve
  void b.http.serve;
}
`,
      "utf8",
    );
    const badCfg = join(dir, "tsconfig.bad.json");
    writeFileSync(
      badCfg,
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2024",
            lib: ["ES2024", "ESNext.Disposable"],
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            noUncheckedIndexedAccess: true,
            exactOptionalPropertyTypes: true,
            allowImportingTsExtensions: true,
            verbatimModuleSyntax: true,
            noEmit: true,
            types: [],
          },
          include: ["./bad_browser.ts"],
        },
        null,
        2,
      ),
      "utf8",
    );
    const badRes = spawnSync(process.execPath, [tscBin, "-p", badCfg, "--noEmit"], {
      encoding: "utf8",
    });
    if (badRes.status !== 0) {
      throw new Error(`bad_browser tsc check failed:\n${badRes.stdout}\n${badRes.stderr}`);
    }
    expect(badRes.status).toBe(0);
  });
});
