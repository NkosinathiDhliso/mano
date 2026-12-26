import type { ManoReply } from './types';

/*
 * Sending a question, in the browser. Framework-free: the React component and
 * the custom element both use it. When the site wants proof that a person is
 * asking, this shows Cloudflare's check and sends the question again.
 */

type Turnstile = {
  render(el: HTMLElement, options: Record<string, unknown>): string;
  remove(id: string): void;
};

const SCRIPT = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
let loading: Promise<Turnstile> | null = null;

function load(): Promise<Turnstile> {
  const ready = () => (window as unknown as { turnstile?: Turnstile }).turnstile;
  loading ??= new Promise<Turnstile>((resolve, reject) => {
    if (ready()) return resolve(ready()!);
    const script = document.createElement('script');
    script.src = SCRIPT;
    script.async = true;
    script.onload = () => (ready() ? resolve(ready()!) : reject(new Error('no turnstile')));
    script.onerror = () => {
      script.remove();
      loading = null;
      reject(new Error('blocked'));
    };
    document.head.append(script);
  });
  return loading;
}

async function check(siteKey: string, place: HTMLElement): Promise<string> {
  const turnstile = await load();
  const box = document.createElement('div');
  // Named, so it lands in the custom element's slot; ignored elsewhere.
  box.slot = 'check';
  box.style.marginTop = '10px';
  place.append(box);
  let id = '';
  try {
    return await new Promise<string>((resolve, reject) => {
      id = turnstile.render(box, {
        sitekey: siteKey,
        action: 'mano',
        callback: resolve,
        'error-callback': () => reject(new Error('failed')),
        'unsupported-callback': () => reject(new Error('unsupported')),
      });
      setTimeout(() => reject(new Error('timed out')), 120_000);
    });
  } finally {
    if (id) turnstile.remove(id);
    box.remove();
  }
}

type Answer = Partial<ManoReply> & { message?: string; error?: string; siteKey?: string };

/** Ask the endpoint. `place` is where a check is shown, if one is needed. */
export async function postQuestion(endpoint: string, body: object, place: HTMLElement | null): Promise<{ ok: boolean; data: Answer | null }> {
  const send = async (token?: string) => {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(token ? { ...body, check: token } : body),
    });
    return { ok: res.ok, data: (await res.json().catch(() => null)) as Answer | null };
  };
  const first = await send();
  if (first.data?.error !== 'check' || !first.data.siteKey || !place) return first;
  try {
    return await send(await check(first.data.siteKey, place));
  } catch {
    return { ok: false, data: { message: 'The check could not be completed. Please try again.' } };
  }
}
