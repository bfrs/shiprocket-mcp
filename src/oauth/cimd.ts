import dns from "node:dns";
import https from "node:https";
import net from "node:net";
import axios from "axios";

/**
 * Client ID Metadata Documents: a client_id that is an HTTPS URL is fetched
 * server-side. The URL comes from an anonymous request, so the fetch is
 * fenced to the public internet: every resolved address must be public, the
 * socket connects only to an address that was checked (no DNS rebinding),
 * and redirects are never followed (no hop to 169.254.169.254 or a pod IP).
 */

export interface ClientMetadata {
  redirectUris: string[];
  /** What the seller sees on the consent page. */
  name: string;
}

export type Resolver = (host: string) => Promise<Array<{ address: string; family: number }>>;

const MAX_DOCUMENT_BYTES = 64 * 1024;
const MAX_REDIRECT_URIS = 10;

const blocked = new net.BlockList();
for (const [prefix, bits] of [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, incl. instance metadata
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved + broadcast
] as const) {
  blocked.addSubnet(prefix, bits, "ipv4");
}
for (const [prefix, bits] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96], // NAT64 can reach any IPv4, internal included
  ["2001:db8::", 32],
  ["fc00::", 7], // unique local, incl. fd00:ec2::254 (EC2 metadata)
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  blocked.addSubnet(prefix, bits, "ipv6");
}

export function isPublicAddress(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) return !blocked.check(ip, "ipv4");
  if (family !== 6) return false;
  // IPv4-mapped (::ffff:a.b.c.d or ::ffff:XXXX:XXXX) is judged as the IPv4 it carries.
  const mapped = ip.toLowerCase().match(/^::ffff:(.+)$/);
  if (mapped) {
    const tail = mapped[1];
    if (net.isIPv4(tail)) return isPublicAddress(tail);
    const hex = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (!hex) return false;
    const n = (parseInt(hex[1], 16) << 16) | parseInt(hex[2], 16);
    return isPublicAddress([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join("."));
  }
  return !blocked.check(ip, "ipv6");
}

const systemResolver: Resolver = (host) => dns.promises.lookup(host, { all: true, verbatim: true });

/** A lookup for the HTTPS agent that only ever hands back the pre-checked addresses. */
function pinnedLookup(addresses: Array<{ address: string; family: number }>) {
  return (
    _host: string,
    options: { all?: boolean },
    callback: (err: Error | null, address: unknown, family?: number) => void
  ): void => {
    if (options?.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  };
}

/** Fetch and validate a CIMD document. Null for anything we will not trust. */
export async function fetchClientMetadata(
  clientId: string,
  resolve: Resolver = systemResolver
): Promise<ClientMetadata | null> {
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;

  try {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const addresses = await resolve(host);
    if (addresses.length === 0 || !addresses.every((a) => isPublicAddress(a.address))) return null;

    const { data } = await axios.get<{ client_id?: unknown; client_name?: unknown; redirect_uris?: unknown }>(
      url.toString(),
      {
        headers: { Accept: "application/json" },
        timeout: 5000,
        maxRedirects: 0,
        proxy: false,
        maxContentLength: MAX_DOCUMENT_BYTES,
        responseType: "json",
        validateStatus: (status) => status === 200,
        httpsAgent: new https.Agent({ lookup: pinnedLookup(addresses) as never }),
      }
    );

    // The document must name itself, so one URL cannot borrow another's identity.
    if (!data || data.client_id !== clientId) return null;
    const uris = data.redirect_uris;
    if (
      !Array.isArray(uris) ||
      uris.length === 0 ||
      uris.length > MAX_REDIRECT_URIS ||
      !uris.every((u) => typeof u === "string")
    ) {
      return null;
    }
    const name =
      typeof data.client_name === "string" && data.client_name.trim()
        ? data.client_name.trim().slice(0, 100)
        : url.host;
    return { redirectUris: uris as string[], name };
  } catch {
    return null;
  }
}
