import { describe, expect, it } from "vitest";
import { isLoopbackRelayUrl, validateRelayOrigin } from "./relay-url";

describe("relay origin validation", () => {
  it("normalizes HTTPS and local development origins", () => {
    expect(validateRelayOrigin(" https://relay.example.test/ ")).toBe("https://relay.example.test");
    expect(validateRelayOrigin("http://127.0.0.1:8787/")).toBe("http://127.0.0.1:8787");
  });

  it("rejects insecure public origins and URL credentials", () => {
    expect(() => validateRelayOrigin("http://relay.example.test")).toThrow(/HTTPS/);
    expect(() => validateRelayOrigin("https://name:secret@relay.example.test")).toThrow(/凭据/);
  });

  it.each(["/v1/rooms", "/v1/rooms/ws/", "/health///"])("normalizes a pasted %s suffix", suffix => {
    expect(validateRelayOrigin("https://relay.example.test" + suffix)).toBe("https://relay.example.test");
    expect(validateRelayOrigin("https://relay.example.test/base" + suffix)).toBe("https://relay.example.test/base");
  });

  it.each(["?token=abc", "#fragment", "?", "#"])("rejects endpoint decorations %s", suffix => {
    expect(() => validateRelayOrigin("https://relay.example.test/v1/rooms" + suffix)).toThrow();
  });

  it("only accepts HTTP(S) base URLs", () => {
    expect(() => validateRelayOrigin("ws://localhost/v1/rooms/abc/ws")).toThrow();
  });
});

describe("loopback relay hostnames", () => {
  it.each(["http://127.0.0.1:8787", "ws://127.0.0.1:8787/v1/rooms/abc/ws", "http://127.255.0.250",
    "http://LOCALHOST/", "ws://[::1]/"])("recognizes %s", url => {
    expect(isLoopbackRelayUrl(url)).toBe(true);
  });
  it.each(["https://127.example.com", "https://127.0.0.1.example.com", "https://127.0.0.1@relay.test",
    "https://example.test/localhost", "http://127.0.0.256", "http://128.0.0.1", "broken"])("rejects %s", url => {
    expect(isLoopbackRelayUrl(url)).toBe(false);
  });
});
