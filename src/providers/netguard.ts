import net from 'node:net';

/**
 * Address classification for hosts that came out of DNS-derived auto-detection (MX, autoconfig, SRV,
 * probing). Such hosts must never point the client (and the mailbox password) at the user's own network,
 * so loopback, private, link-local, CGNAT, unique-local, multicast, documentation and otherwise
 * non-global addresses are rejected. Explicit user-configured hosts are not checked.
 */

function v4Octets(ip: string): number[] | null {
  if (net.isIP(ip) !== 4) return null;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const o = [m[1], m[2], m[3], m[4]].map((x) => Number(x));
  return o.every((x) => x >= 0 && x <= 255) ? o : null;
}

/** True when the IPv4 address is globally routable (not private, loopback, link-local, CGNAT, reserved...). */
function isPublicV4(o: number[]): boolean {
  const [a = 0, b = 0, c = 0] = o;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT 100.64/10
  if (a === 169 && b === 254) return false; // link-local
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // IETF protocol / TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return false; // 6to4 relay anycast
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
  if (a >= 224) return false; // multicast, reserved, broadcast
  return true;
}

/** Expands an IPv6 text address to 8 hextets, or null when it is not valid. */
function v6Hextets(ip: string): number[] | null {
  let s = ip;
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  if (net.isIP(s) !== 6) return null;
  // Embedded IPv4 tail (::ffff:1.2.3.4) -> two hextets.
  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  if (tail.includes('.')) {
    const o = v4Octets(tail);
    if (!o) return null;
    const hi = ((o[0] ?? 0) << 8) | (o[1] ?? 0);
    const lo = ((o[2] ?? 0) << 8) | (o[3] ?? 0);
    s = `${s.slice(0, lastColon + 1)}${hi.toString(16)}:${lo.toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves[1] !== undefined && halves[1] !== '' ? halves[1].split(':') : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 0) return null;
  const parts = halves.length === 1 ? head : [...head, ...Array<string>(missing).fill('0'), ...rest];
  const out = parts.map((p) => parseInt(p, 16));
  return out.length === 8 && out.every((x) => Number.isInteger(x) && x >= 0 && x <= 0xffff) ? out : null;
}

function v4FromHextets(hi: number, lo: number): number[] {
  return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
}

function isPublicV6(h: number[]): boolean {
  const [h0 = 0, h1 = 0, h2 = 0, h3 = 0, h4 = 0, h5 = 0, h6 = 0, h7 = 0] = h;
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d, includes :: and ::1): judge the IPv4 part.
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && (h5 === 0xffff || h5 === 0)) {
    return isPublicV4(v4FromHextets(h6, h7));
  }
  // NAT64 well-known prefix 64:ff9b::/96 embeds an IPv4 address; the local-use prefix is never public.
  if (h0 === 0x64 && h1 === 0xff9b) {
    return h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && isPublicV4(v4FromHextets(h6, h7));
  }
  // 6to4 2002::/16 embeds an IPv4 address in the next 32 bits.
  if (h0 === 0x2002) return isPublicV4(v4FromHextets(h1, h2));
  // Only 2000::/3 is global unicast; everything else (fc00::/7, fe80::/10, ff00::/8, ::, ...) is not.
  if (h0 < 0x2000 || h0 > 0x3fff) return false;
  if (h0 === 0x2001 && h1 === 0x0db8) return false; // documentation
  if (h0 === 0x2001 && h1 === 0) return false; // Teredo
  if (h0 === 0x3fff && h1 <= 0x0fff) return false; // documentation 3fff::/20
  return true;
}

/** True only for a globally routable IPv4/IPv6 address (text form). Unparseable input -> false. */
export function isPublicAddress(ip: string): boolean {
  const trimmed = ip.trim().replace(/^\[|\]$/g, '');
  const v4 = v4Octets(trimmed);
  if (v4) return isPublicV4(v4);
  const v6 = v6Hextets(trimmed);
  return v6 ? isPublicV6(v6) : false;
}

/**
 * Host names that are really addresses: IP literals, and all-numeric / hex last labels such as `2130706433`,
 * `0x7f.1` or `127.1` (which resolver libraries turn into addresses). A real TLD is never numeric.
 */
export function looksLikeIpLiteral(host: string): boolean {
  const h = host.trim().replace(/^\[|\]$/g, '');
  if (net.isIP(h) !== 0) return true;
  const last = h.replace(/\.+$/, '').split('.').pop() ?? '';
  return /^\d+$/.test(last) || /^0x[0-9a-f]*$/i.test(last);
}
