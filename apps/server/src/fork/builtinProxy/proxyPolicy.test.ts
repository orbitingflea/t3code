import { describe, expect, it } from "vite-plus/test";

import {
  isBlockedPortProxyPath,
  parseBlockedPorts,
  parseLoopbackHttpUpstream,
  parsePortProxyRequest,
  parseValidPort,
  parseVscodeRequest,
  rewriteRedirectLocation,
  stripProxyTicketFromSearch,
} from "./proxyPolicy.ts";

describe("builtinProxy policy", () => {
  it("validates TCP port strings strictly", () => {
    expect(parseValidPort("1")).toBe(1);
    expect(parseValidPort("3000")).toBe(3000);
    expect(parseValidPort("65535")).toBe(65_535);
    for (const invalid of ["", "0", "0080", "65536", "-1", "+80", "3000a", "0x50", " 3000"]) {
      expect(parseValidPort(invalid), invalid).toBeNull();
    }
  });

  it("parses comma and whitespace separated blocked ports", () => {
    expect([...parseBlockedPorts(undefined)]).toEqual([]);
    expect([...parseBlockedPorts("3000, 3001  8080\n9000,bad,0,70000")]).toEqual([
      3000, 3001, 8080, 9000,
    ]);
  });

  it("parses /port/<n> redirects, proxied paths, and invalid ports", () => {
    expect(parsePortProxyRequest("/port/5173?foo=1&bar=2")).toEqual({
      _tag: "RedirectSlash",
      port: 5173,
      location: "/port/5173/?foo=1&bar=2",
    });
    expect(parsePortProxyRequest("/port/5173/")).toEqual({
      _tag: "Proxy",
      port: 5173,
      upstreamPath: "/",
      search: "",
    });
    expect(parsePortProxyRequest("/port/5173/api/items?page=2")).toEqual({
      _tag: "Proxy",
      port: 5173,
      upstreamPath: "/api/items",
      search: "?page=2",
    });
    for (const invalid of [
      "/port",
      "/port/",
      "/port/0/",
      "/port/65536/",
      "/port/abc/x",
      "/port/080/x",
      "/PORT/3000/",
      "//port/3000/",
    ]) {
      expect(parsePortProxyRequest(invalid), invalid).toEqual({ _tag: "InvalidPort" });
    }
  });

  it("blocks normalized /__open-in-editor paths across traversal and encoding", () => {
    for (const blocked of [
      "/__open-in-editor",
      "/__open-in-editor/",
      "/__open-in-editor/file",
      "//__open-in-editor",
      "/a/../__open-in-editor",
      "/a/./b/../../__open-in-editor/x",
      "/%5f%5fopen-in-editor",
      "/%5F%5Fopen-in-editor/%ZZ",
      "/a/%2e%2e/__open-in-editor",
      "/%255f%255fopen-in-editor",
      "/__OPEN-IN-EDITOR",
      "\\__open-in-editor",
    ]) {
      expect(isBlockedPortProxyPath(blocked), blocked).toBe(true);
    }
    for (const allowed of [
      "/",
      "/index.html",
      "/__open-in-editor-extra",
      "/nested/__open-in-editor",
      "/files/my%20file.txt",
    ]) {
      expect(isBlockedPortProxyPath(allowed), allowed).toBe(false);
    }
  });

  it("parses case-insensitive /vscode redirects and subpaths", () => {
    expect(parseVscodeRequest("/vscode")).toEqual({
      _tag: "RedirectSlash",
      location: "/vscode/",
    });
    expect(parseVscodeRequest("/VSCODE?folder=/tmp/repo")).toEqual({
      _tag: "RedirectSlash",
      location: "/vscode/?folder=/tmp/repo",
    });
    expect(parseVscodeRequest("/VSCode/static/out.js?v=1")).toEqual({
      _tag: "Proxy",
      upstreamPath: "/static/out.js",
      search: "?v=1",
    });
    expect(parseVscodeRequest("/vscode/")).toEqual({
      _tag: "Proxy",
      upstreamPath: "/",
      search: "",
    });
    expect(parseVscodeRequest("/vscode-other")).toEqual({ _tag: "NotMatched" });
  });

  it("accepts only loopback HTTP URLs for T3CODE_WEB_VSCODE_UPSTREAM", () => {
    expect(parseLoopbackHttpUpstream(undefined)).toEqual({ _tag: "Unset" });
    expect(parseLoopbackHttpUpstream("   ")).toEqual({ _tag: "Unset" });
    expect(parseLoopbackHttpUpstream("http://127.0.0.1:8080/")).toEqual({
      _tag: "Valid",
      baseUrl: "http://127.0.0.1:8080",
    });
    expect(parseLoopbackHttpUpstream("http://localhost:8080/base/")).toEqual({
      _tag: "Valid",
      baseUrl: "http://localhost:8080/base",
    });
    expect(parseLoopbackHttpUpstream("http://[::1]:8080")).toEqual({
      _tag: "Valid",
      baseUrl: "http://[::1]:8080",
    });
    for (const invalid of [
      "https://127.0.0.1:8080",
      "http://example.com:8080",
      "http://192.168.1.10:8080",
      "http://user:pass@127.0.0.1:8080",
      "http://127.0.0.1:8080/?a=1",
      "not-a-url",
    ]) {
      expect(parseLoopbackHttpUpstream(invalid)._tag, invalid).toBe("Invalid");
    }
  });

  it("rewrites same-origin and root-relative redirect locations under the mount prefix", () => {
    expect(rewriteRedirectLocation("/login", "http://127.0.0.1:3000", "/port/3000")).toBe(
      "/port/3000/login",
    );
    expect(
      rewriteRedirectLocation(
        "http://127.0.0.1:3000/dashboard?tab=1",
        "http://127.0.0.1:3000",
        "/port/3000",
      ),
    ).toBe("/port/3000/dashboard?tab=1");
    expect(
      rewriteRedirectLocation("/port/3000/already", "http://127.0.0.1:3000", "/port/3000"),
    ).toBe("/port/3000/already");
    expect(rewriteRedirectLocation("./relative", "http://127.0.0.1:3000", "/port/3000")).toBe(
      "./relative",
    );
    expect(
      rewriteRedirectLocation("//other.example/x", "http://127.0.0.1:3000", "/port/3000"),
    ).toBe("//other.example/x");
    expect(
      rewriteRedirectLocation("https://other.example/x", "http://127.0.0.1:3000", "/port/3000"),
    ).toBe("https://other.example/x");
  });

  it("strips proxy auth query parameters including percent-encoded names without disturbing other parameters", () => {
    expect(stripProxyTicketFromSearch("")).toBe("");
    expect(stripProxyTicketFromSearch("?folder=/home/user/repo")).toBe("?folder=/home/user/repo");
    expect(stripProxyTicketFromSearch("?wsTicket=secret&folder=/tmp")).toBe("?folder=%2Ftmp");
    expect(stripProxyTicketFromSearch("?wsTicket=secret&dpop=proof")).toBe("");
    expect(stripProxyTicketFromSearch("?%77sTicket=secret&folder=/tmp")).toBe("?folder=%2Ftmp");
    expect(stripProxyTicketFromSearch("?ws%54icket=secret&%64pop=proof")).toBe("");
    expect(stripProxyTicketFromSearch("?a=1&%64pop=proof&b=2")).toBe("?a=1&b=2");
  });
});
