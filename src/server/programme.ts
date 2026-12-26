import type { Price, Allowance, Ledger } from './budget';
import { withCors } from './guard';
import { buildHandler, type ManoHandlerConfig } from './handler';
import { change, within, type ManoStore } from './store';

/*
 * One endpoint for several approved sites that share one API key. Each site
 * has its own allowance, and all of them together have a cap.
 */

export type SponsoredSite = {
  id: string;
  name: string;
  about?: string;
  contactPath?: string;
  /** Where the site is, first the address its pages are read from. */
  origins: string[];
  questionsPerMonth: number;
  /** A second limit, because questions about a large site cost more. */
  monthlyUsd: number;
  /** The last day of sponsorship, as YYYY-MM-DD. */
  endsOn: string;
  paused?: boolean;
};

export type ManoProgrammeConfig = {
  model: string;
  /** The most all sites together can spend in a calendar month, in US dollars. */
  monthlyUsd: number;
  store: ManoStore;
  price?: Price;
  visitorAddress?: ManoHandlerConfig['visitorAddress'];
};

const SITES = 'programme/sites';
const RECHECK_MS = 60_000;
export const SITE_ID = /^[a-z0-9][a-z0-9-]{1,39}$/;

type Sites = Record<string, SponsoredSite>;

export async function readSites(store: ManoStore): Promise<Sites> {
  return ((await store.get(SITES))?.value as Sites | undefined) ?? {};
}

export function saveSite(store: ManoStore, id: string, update: (site: SponsoredSite | undefined) => SponsoredSite): Promise<SponsoredSite> {
  return change<Sites, SponsoredSite>(store, SITES, (sites) => {
    const site = update(sites && Object.hasOwn(sites, id) ? sites[id] : undefined);
    return { value: { ...sites, [id]: site }, result: site };
  });
}

const totalStore = (store: ManoStore) => within(store, 'programme/total');
const siteStore = (store: ManoStore, id: string) => within(store, `programme/site/${id}`);
const byMonth = (now: Date) => now.toISOString().slice(0, 7);

/** What a site, or with no id all of them, used in a month (YYYY-MM). */
export async function readUsage(store: ManoStore, month: string, id?: string): Promise<{ asked: number; spent: number }> {
  const ledger = (await (id ? siteStore(store, id) : totalStore(store)).get(month))?.value as Ledger | undefined;
  return { asked: ledger?.asked ?? 0, spent: ledger?.spent ?? 0 };
}

export function hasEnded(site: SponsoredSite, now = new Date()): boolean {
  return now.toISOString().slice(0, 10) > site.endsOn;
}

function refuse(status: number, error: string, message: string): Response {
  return Response.json({ error, message }, { status });
}

/** The site's id is the last part of the endpoint's path, such as `/api/mano/green-door`. */
export function createManoProgramme(config: ManoProgrammeConfig) {
  const total: Allowance = {
    store: totalStore(config.store),
    key: byMonth,
    limits: {
      monthlyUsd: config.monthlyUsd,
      dailyUsd: config.monthlyUsd / 5,
      questionsPerMonth: Infinity,
      questionsPerDay: Infinity,
      documentsPerDay: 0,
    },
  };
  const handlers = new Map<string, { made: string; handle: (req: Request) => Promise<Response> }>();
  let known: { sites: Sites; at: number } | null = null;

  async function siteFor(id: string): Promise<SponsoredSite | null> {
    if (!known || Date.now() - known.at > RECHECK_MS) known = { sites: await readSites(config.store), at: Date.now() };
    return Object.hasOwn(known.sites, id) ? known.sites[id] : null;
  }

  function handlerFor(site: SponsoredSite) {
    const made = JSON.stringify(site);
    const existing = handlers.get(site.id);
    if (existing?.made === made) return existing.handle;
    const store = siteStore(config.store, site.id);
    const answer = buildHandler(
      {
        site: { name: site.name, about: site.about, contactPath: site.contactPath },
        model: config.model,
        content: { origin: site.origins[0], sameHost: true, maxChars: 60_000 },
        allowedOrigins: site.origins,
        store,
        visitorAddress: config.visitorAddress,
        ...(config.price ? { budget: { monthlyUsd: site.monthlyUsd, price: config.price } } : {}),
      },
      {
        salt: site.id,
        allowances: [
          {
            store,
            key: byMonth,
            limits: {
              monthlyUsd: site.monthlyUsd,
              dailyUsd: site.monthlyUsd / 5,
              questionsPerMonth: site.questionsPerMonth,
              questionsPerDay: Math.ceil(site.questionsPerMonth / 5),
              documentsPerDay: 0,
            },
          },
          total,
        ],
      },
    );
    const handle = withCors(async (req) => {
      // Listing forms uses no AI, so saved details keep working.
      if (req.method === 'POST' && (site.paused || hasEnded(site))) {
        const contact = site.contactPath ? ' Please use the contact page.' : '';
        return refuse(503, 'paused', `Questions are paused for now.${contact}`);
      }
      return answer(req);
    }, site.origins);
    handlers.set(site.id, { made, handle });
    return handle;
  }

  return async function handle(req: Request): Promise<Response> {
    const id = new URL(req.url).pathname.split('/').filter(Boolean).at(-1) ?? '';
    let site: SponsoredSite | null;
    try {
      site = SITE_ID.test(id) ? await siteFor(id) : null;
    } catch (error) {
      console.error(`Mano: the list of sites could not be read (${error instanceof Error ? error.message : 'unknown'})`);
      return refuse(503, 'unavailable', 'That could not be answered just now. Please try again.');
    }
    if (!site) return refuse(404, 'not_configured', 'Questions are not switched on yet.');
    return handlerFor(site)(req);
  };
}
