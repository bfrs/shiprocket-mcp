import axios from "axios";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchClientMetadata, isPublicAddress, type Resolver } from "./cimd";

const CLIENT_ID = "https://client.example.com/oauth/metadata.json";
const PUBLIC_IP = "93.184.216.34";
const resolvesTo = (...addresses: string[]): Resolver => async () =>
  addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));

describe("isPublicAddress", () => {
  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "fe80::1",
    "fc00::1",
    "fd00:ec2::254",
    "::ffff:169.254.169.254",
    "::ffff:10.0.0.1",
    "64:ff9b::a9fe:a9fe",
  ])("blocks %s", (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });

  it.each(["8.8.8.8", PUBLIC_IP, "2606:4700:4700::1111"])("allows %s", (ip) => {
    expect(isPublicAddress(ip)).toBe(true);
  });

  it("treats anything that is not an IP as not public", () => {
    expect(isPublicAddress("localhost")).toBe(false);
  });
});

describe("fetchClientMetadata", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["plain http", "http://client.example.com/meta.json"],
    ["embedded credentials", "https://user:pw@client.example.com/meta.json"],
    ["a non-default port", "https://client.example.com:8443/meta.json"],
    ["not a URL", "sr_client_abc"],
  ])("refuses %s without fetching", async (_label, clientId) => {
    const get = vi.spyOn(axios, "get");
    expect(await fetchClientMetadata(clientId, resolvesTo(PUBLIC_IP))).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  it("refuses a host that resolves to the instance metadata address, without fetching", async () => {
    const get = vi.spyOn(axios, "get");
    expect(await fetchClientMetadata(CLIENT_ID, resolvesTo("169.254.169.254"))).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  it("refuses a host when any one of its addresses is private", async () => {
    const get = vi.spyOn(axios, "get");
    expect(await fetchClientMetadata(CLIENT_ID, resolvesTo(PUBLIC_IP, "10.0.0.5"))).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  it("fetches with no redirects, no proxy and a size cap, connecting only to the checked address", async () => {
    const get = vi.spyOn(axios, "get").mockResolvedValue({
      status: 200,
      data: { client_id: CLIENT_ID, client_name: "Example", redirect_uris: ["https://client.example.com/cb"] },
    });

    const doc = await fetchClientMetadata(CLIENT_ID, resolvesTo(PUBLIC_IP));
    expect(doc).toEqual({ redirectUris: ["https://client.example.com/cb"], name: "Example" });

    const config = get.mock.calls[0][1]!;
    expect(config.maxRedirects).toBe(0);
    expect(config.proxy).toBe(false);
    expect(config.maxContentLength).toBeLessThanOrEqual(64 * 1024);

    // The socket must go to the address that was checked, not a fresh DNS answer.
    const lookup = (config.httpsAgent as { options: { lookup: Function } }).options.lookup;
    const all = await new Promise((resolve, reject) =>
      lookup("client.example.com", { all: true }, (err: Error | null, addrs: unknown) =>
        err ? reject(err) : resolve(addrs)
      )
    );
    expect(all).toEqual([{ address: PUBLIC_IP, family: 4 }]);
    const single = await new Promise((resolve, reject) =>
      lookup("client.example.com", {}, (err: Error | null, address: string, family: number) =>
        err ? reject(err) : resolve({ address, family })
      )
    );
    expect(single).toEqual({ address: PUBLIC_IP, family: 4 });
  });

  it("refuses a document whose client_id is not its own URL", async () => {
    vi.spyOn(axios, "get").mockResolvedValue({
      status: 200,
      data: { client_id: "https://other.example.com/meta.json", redirect_uris: ["https://x.example/cb"] },
    });
    expect(await fetchClientMetadata(CLIENT_ID, resolvesTo(PUBLIC_IP))).toBeNull();
  });

  it("refuses a document without a non-empty list of string redirect_uris", async () => {
    for (const redirect_uris of [[42], [], "https://x.example/cb"]) {
      vi.spyOn(axios, "get").mockResolvedValue({ status: 200, data: { client_id: CLIENT_ID, redirect_uris } });
      expect(await fetchClientMetadata(CLIENT_ID, resolvesTo(PUBLIC_IP))).toBeNull();
    }
  });

  it("returns null when the fetch fails, e.g. the server answers with a redirect", async () => {
    vi.spyOn(axios, "get").mockRejectedValue(new Error("Maximum number of redirects exceeded"));
    expect(await fetchClientMetadata(CLIENT_ID, resolvesTo(PUBLIC_IP))).toBeNull();
  });
});
