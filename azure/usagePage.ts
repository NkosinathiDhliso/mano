import type { SponsoredSite } from '../src/server/programme';

export type SiteUsage = { site: SponsoredSite; ended: boolean; asked: number; spent: number };

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const dollars = (n: number) => (n > 0 && n < 0.01 ? 'under $0.01' : `$${n.toFixed(2)}`);
const count = (n: number) => n.toLocaleString('en-ZA');

function status({ site, ended }: SiteUsage, used: number): [string, string] {
  if (site.paused) return ['Paused', 'off'];
  if (ended) return ['Ended', 'off'];
  if (used >= 1) return ['Used up', 'full'];
  if (used >= 0.8) return ['Nearly used up', 'near'];
  return ['On', 'on'];
}

export function usagePage(rows: SiteUsage[], total: { asked: number; spent: number }, month: string): string {
  const title = new Date(`${month}-01T00:00:00Z`).toLocaleDateString('en-ZA', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const cards = rows
    .map((row) => {
      const { site, asked, spent } = row;
      const used = Math.max(asked / site.questionsPerMonth, spent / site.monthlyUsd);
      const [label, tone] = status(row, used);
      return `<li>
  <div class="top"><h2>${escape(site.name)}</h2><span class="${tone}">${label}</span></div>
  <p>${escape(new URL(site.origins[0]).host)}</p>
  <progress max="100" value="${Math.min(100, Math.round(used * 100))}" aria-label="Allowance used"></progress>
  <dl>
    <div><dt>Questions</dt><dd>${count(asked)} of ${count(site.questionsPerMonth)}</dd></div>
    <div><dt>Cost</dt><dd>${dollars(spent)} of ${dollars(site.monthlyUsd)}</dd></div>
    <div><dt>Until</dt><dd>${escape(site.endsOn)}</dd></div>
  </dl>
</li>`;
    })
    .join('\n');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Mano usage, ${title}</title>
<style>
  body { margin: 0; padding: 40px 20px; background: #fff; color: #1c2430; font: 16px/1.5 system-ui, sans-serif; }
  main { max-width: 880px; margin: 0 auto; }
  h1, h2, p, dl, dd, ul { margin: 0; padding: 0; }
  h1 { font-size: 28px; }
  main > p { margin: 6px 0 28px; color: #4d5866; }
  ul { list-style: none; display: grid; gap: 16px; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); }
  li { padding: 20px; border-radius: 20px; background: #eef1f5; }
  .top { display: flex; justify-content: space-between; align-items: start; gap: 12px; }
  h2 { font-size: 18px; overflow-wrap: anywhere; }
  li p { color: #4d5866; overflow-wrap: anywhere; }
  span { padding: 2px 12px; border-radius: 999px; font-size: 14px; white-space: nowrap; }
  .on { background: #cfeedd; color: #0e4a2c; }
  .near { background: #fbe3b0; color: #573b00; }
  .full { background: #f8cfca; color: #6d140b; }
  .off { background: #d6dce4; color: #38424f; }
  progress { appearance: none; width: 100%; height: 10px; margin: 16px 0; border: 0; border-radius: 999px; overflow: hidden; background: #d6dce4; }
  progress::-webkit-progress-bar { background: #d6dce4; }
  progress::-webkit-progress-value { background: #2d4a73; border-radius: 999px; }
  progress::-moz-progress-bar { background: #2d4a73; border-radius: 999px; }
  dl { display: grid; gap: 4px; }
  dl div { display: flex; justify-content: space-between; }
  dt { color: #4d5866; }
</style>
</head>
<body>
<main>
<h1>${title}</h1>
<p>${count(total.asked)} questions, ${dollars(total.spent)} in total. Estimated from Anthropic's list prices.</p>
<ul>
${cards}
</ul>
</main>
</body>
</html>
`;
}
