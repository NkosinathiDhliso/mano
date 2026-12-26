export type BotCheck = {
  /** Cloudflare Turnstile keys, from the Cloudflare dashboard. The site key is public, the secret is not. */
  siteKey: string;
  secret: string;
  /** Questions a visitor can ask in a day before the check. Documents always need it. Default 5. */
  after?: number;
};

/**
 * Whether the request was made by a page of this site. A browser fills in
 * these headers itself, so another website cannot use this endpoint through
 * its visitors. A script can write them, which is what the limits are for.
 */
export function fromThisSite(req: Request, allowed: string[] = []): boolean {
  const origin = req.headers.get('origin');
  if (origin && allowed.includes(origin)) return true;
  const site = req.headers.get('sec-fetch-site');
  if (site) return site === 'same-origin';
  if (!origin) return false;
  try {
    const host = new URL(origin).host;
    return [new URL(req.url).host, req.headers.get('host'), req.headers.get('x-forwarded-host')].includes(host);
  } catch {
    return false;
  }
}

/** Answer browsers calling from the listed origins, for an endpoint on a different address from the site. */
export function withCors(handler: (req: Request) => Promise<Response>, origins: string[]) {
  return async (req: Request): Promise<Response> => {
    const origin = req.headers.get('origin');
    const allowed = origin !== null && origins.includes(origin);
    const res = req.method === 'OPTIONS' ? new Response(null, { status: 204 }) : await handler(req);
    res.headers.set('vary', 'Origin');
    if (allowed) {
      res.headers.set('access-control-allow-origin', origin);
      if (req.method === 'OPTIONS') {
        res.headers.set('access-control-allow-methods', 'GET, POST');
        res.headers.set('access-control-allow-headers', 'content-type');
        res.headers.set('access-control-max-age', '3600');
      }
    }
    return res;
  };
}

/** Ask Cloudflare whether a check was passed. Each token works once. */
export async function passed(secret: string, token: string, address: string): Promise<boolean> {
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // An IPv6 address is held here only as its network part, which Cloudflare cannot use.
      body: JSON.stringify({ secret, response: token, ...(address.includes('.') ? { remoteip: address } : {}) }),
      signal: AbortSignal.timeout(8000),
    });
    return ((await res.json()) as { success?: boolean }).success === true;
  } catch {
    return false;
  }
}
