import { AzureCliCredential } from '@azure/identity';
import { ContainerClient } from '@azure/storage-blob';
import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { azureStore } from '../src/server';
import { hasEnded, readSites, readUsage, saveSite, SITE_ID, type SponsoredSite } from '../src/server/programme';
import { dollars, usagePage, type SiteUsage } from './usagePage';

const HELP = `Approve sites for the starter programme and see what they use.

  npm run sites -- add <id> --name "Green Door" --origin https://greendoor.org [--origin https://www.greendoor.org]
                       [--about "a community bakery"] [--contact /contact]
                       [--questions 1000] [--usd 2] [--months 3]
  npm run sites -- list
  npm run sites -- pause <id>
  npm run sites -- resume <id>
  npm run sites -- renew <id> [--months 3] [--questions 1000] [--usd 2]
  npm run sites -- usage [--month 2027-01]      writes mano-usage.html

Set MANO_STORE_URL to the storage address, and sign in with "az login".`;

class Problem extends Error {}

function openStore() {
  const { MANO_STORE_CONNECTION: connection, MANO_STORE_URL: url } = process.env;
  if (connection) return azureStore(new ContainerClient(connection, 'mano'));
  if (!url) throw new Problem('Set MANO_STORE_URL first. It is the storeUrl output of the deployment.');
  return azureStore(new ContainerClient(url, new AzureCliCredential()));
}

function positive(name: string, value: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Problem(`--${name} must be a number above zero.`);
  return n;
}

function originOf(value: string): string {
  const url = URL.canParse(value) ? new URL(value) : null;
  const local = url?.hostname === 'localhost' && Boolean(process.env.MANO_STORE_CONNECTION);
  if (!url || (url.protocol !== 'https:' && !local)) throw new Problem(`${value} is not an https address.`);
  return url.origin;
}

function monthsFrom(start: Date, months: number): string {
  const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + months + 1, 0));
  end.setUTCDate(Math.min(start.getUTCDate(), end.getUTCDate()));
  return end.toISOString().slice(0, 10);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      name: { type: 'string' },
      about: { type: 'string' },
      contact: { type: 'string' },
      origin: { type: 'string', multiple: true },
      questions: { type: 'string' },
      usd: { type: 'string' },
      months: { type: 'string' },
      month: { type: 'string' },
    },
  });
  const [command, id] = positionals;
  if (!command || !['add', 'list', 'pause', 'resume', 'renew', 'usage'].includes(command)) {
    console.log(HELP);
    return;
  }
  const store = openStore();
  const now = new Date();

  if (command === 'list' || command === 'usage') {
    const month = values.month ?? now.toISOString().slice(0, 7);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Problem('--month looks like 2027-01.');
    const sites = Object.values(await readSites(store)).sort((a, b) => a.name.localeCompare(b.name));
    const rows: SiteUsage[] = await Promise.all(
      sites.map(async (site) => ({ site, ended: hasEnded(site, now), ...(await readUsage(store, month, site.id)) })),
    );
    const total = await readUsage(store, month);
    if (command === 'usage') {
      await writeFile('mano-usage.html', usagePage(rows, total, month));
      console.log('Written to mano-usage.html');
      return;
    }
    console.table(
      rows.map(({ site, ended, asked, spent }) => ({
        id: site.id,
        questions: `${asked} of ${site.questionsPerMonth}`,
        spent: `${dollars(spent)} of ${dollars(site.monthlyUsd)}`,
        until: site.endsOn,
        status: site.paused ? 'paused' : ended ? 'ended' : 'on',
      })),
    );
    console.log(`${month}: ${total.asked} questions, ${dollars(total.spent)} in total`);
    return;
  }

  if (!id || !SITE_ID.test(id)) throw new Problem('Give the site a short id: lowercase letters, digits and hyphens.');
  const months = Math.round(positive('months', values.months ?? '3'));
  const saved = await saveSite(store, id, (site): SponsoredSite => {
    if (command === 'add') {
      if (site) throw new Problem(`${id} already exists. Use renew, pause or resume.`);
      if (!values.name || !values.origin?.length) throw new Problem('--name and --origin are needed.');
      return {
        id,
        name: values.name,
        about: values.about,
        contactPath: values.contact,
        origins: [...new Set(values.origin.map(originOf))],
        questionsPerMonth: Math.round(positive('questions', values.questions ?? '1000')),
        monthlyUsd: positive('usd', values.usd ?? '2'),
        endsOn: monthsFrom(now, months),
      };
    }
    if (!site) throw new Problem(`There is no site called ${id}.`);
    if (command === 'pause') return { ...site, paused: true };
    if (command === 'resume') return { ...site, paused: undefined };
    return {
      ...site,
      questionsPerMonth: values.questions ? Math.round(positive('questions', values.questions)) : site.questionsPerMonth,
      monthlyUsd: values.usd ? positive('usd', values.usd) : site.monthlyUsd,
      endsOn: monthsFrom(now, months),
    };
  });
  console.log(`${saved.name} (${id}): ${saved.paused ? 'paused' : `on until ${saved.endsOn}`}, ${saved.questionsPerMonth} questions or $${saved.monthlyUsd} a month.`);
  console.log('Changes take up to a minute to reach the site.');
  if (command === 'add') console.log(`Endpoint path: /api/mano/${id}`);
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
