import { change, type ManoStore } from './store';

export type Limits = {
  /** Questions per visitor. */
  perMinute: number;
  perDay: number;
  /** Questions from everyone together. */
  globalPerDay: number;
};

export const DEFAULT_LIMITS: Limits = { perMinute: 8, perDay: 40, globalPerDay: 1500 };

const MINUTE = 60_000;

/* Cloudflare's published addresses, https://www.cloudflare.com/ips (December 2026). */
const CLOUDFLARE_V4 =
  '173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 141.101.64.0/18 108.162.192.0/18 190.93.240.0/20 188.114.96.0/20 197.234.240.0/22 198.41.128.0/17 162.158.0.0/15 104.16.0.0/13 104.24.0.0/14 172.64.0.0/13 131.0.72.0/22'
    .split(' ')
    .map((range) => {
      const [base, bits] = range.split('/');
      return { base: v4(base)!, size: 2 ** (32 - Number(bits)) };
    });
const CLOUDFLARE_V6 = [
  [0x2400, 0xcb00], [0x2606, 0x4700], [0x2803, 0xf800], [0x2405, 0xb500], [0x2405, 0x8100], [0x2c0f, 0xf248],
];

function v4(ip: string): number | null {
  const m = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(ip);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.some((n) => n > 255) ? null : parts.reduce((sum, n) => sum * 256 + n, 0);
}

/** The first four groups of an IPv6 address: the part one home or phone keeps. */
function v6(ip: string): number[] | null {
  if (!/^[0-9a-f:]+$/i.test(ip) || !ip.includes(':')) return null;
  const [left, right] = ip.split('::');
  const head = left ? left.split(':') : [];
  const tail = right ? right.split(':') : [];
  const full = right === undefined ? head : [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail];
  return full.length === 8 ? full.slice(0, 4).map((g) => parseInt(g || '0', 16)) : null;
}

export function isCloudflare(ip: string): boolean {
  const four = v4(ip);
  if (four !== null) return CLOUDFLARE_V4.some(({ base, size }) => four >= base && four < base + size);
  const six = v6(ip);
  if (!six) return false;
  return CLOUDFLARE_V6.some(([a, b]) => six[0] === a && six[1] === b) || (six[0] === 0x2a06 && six[1] >= 0x98c0 && six[1] <= 0x98c7);
}

/**
 * The visitor's address. On Netlify the platform reports who connected. When
 * that is Cloudflare, the real visitor is in Cloudflare's own header, which is
 * believed only then: anyone else could write whatever they like in it.
 */
export function visitorAddress(req: Request): string {
  const netlify = req.headers.get('x-nf-client-connection-ip')?.trim();
  const cloudflare = req.headers.get('cf-connecting-ip')?.trim();
  const ip = netlify
    ? cloudflare && isCloudflare(netlify)
      ? cloudflare
      : netlify
    : (cloudflare ?? req.headers.get('x-real-ip')?.trim() ?? req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? 'unknown');
  return network(ip);
}

/** One IPv6 connection has billions of addresses, so its network part counts as the visitor. */
export function network(ip: string): string {
  return v6(ip)?.map((g) => g.toString(16)).join(':') ?? ip;
}

/** A code for the visitor that changes daily and cannot be turned back into an address. */
async function code(secret: string, day: string, address: string): Promise<string> {
  const bytes = (text: string) => new TextEncoder().encode(text);
  const key = await crypto.subtle.importKey('raw', bytes(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes(`mano|${day}|${address}`)));
  return Array.from(mac.slice(0, 12), (b) => b.toString(16).padStart(2, '0')).join('');
}

type Visitor = { q: number[]; d: number[]; ok?: true };
type Group = { day: string; visitors: Record<string, Visitor> };
const MAX_GROUP = 400;

export type VisitRules = {
  limits: Limits;
  documents: { perMinute: number; perDay: number };
  /** Ask for a bot check after this many questions in a day, and for every first document. Null: never. */
  checkAfter: number | null;
};

/**
 * Count one question from a visitor. Visitors are spread over 256 records that
 * start afresh each day, so nothing about them is kept for longer.
 */
export async function visit(
  store: ManoStore,
  rules: VisitRules,
  who: { address: string; secret: string; isDocument: boolean; passedCheck: boolean },
  now = Date.now(),
): Promise<'ok' | 'limited' | 'documents_limited' | 'check'> {
  const day = new Date(now).toISOString().slice(0, 10);
  const id = await code(who.secret, day, who.address);
  return change<Group, 'ok' | 'limited' | 'documents_limited' | 'check'>(store, `visitors/${id.slice(0, 2)}`, (stored) => {
    const group: Group = stored?.day === day ? stored : { day, visitors: {} };
    const visitor: Visitor = group.visitors[id] ?? { q: [], d: [] };
    const recent = (times: number[]) => times.filter((t) => now - t < MINUTE).length;
    if (visitor.q.length >= rules.limits.perDay || recent(visitor.q) >= rules.limits.perMinute) return { result: 'limited' };
    if (who.isDocument && (visitor.d.length >= rules.documents.perDay || recent(visitor.d) >= rules.documents.perMinute)) {
      return { result: 'documents_limited' };
    }
    if (who.passedCheck) visitor.ok = true;
    if (rules.checkAfter !== null && !visitor.ok && (who.isDocument || visitor.q.length >= rules.checkAfter)) return { result: 'check' };
    visitor.q.push(now);
    if (who.isDocument) visitor.d.push(now);
    // Under a flood of addresses the oldest are dropped; the budget still holds.
    const others = Object.entries(group.visitors).filter(([key]) => key !== id);
    group.visitors = Object.fromEntries([...others.slice(-MAX_GROUP), [id, visitor]]);
    return { value: group, result: 'ok' };
  });
}
