import { isCloudflare } from './visitors';
import type { ManoStore } from './store';

// Structural types, so the library does not depend on the Azure packages.
type Blob = {
  download(): Promise<{ etag?: string; readableStreamBody?: AsyncIterable<unknown> }>;
  upload(
    body: string,
    length: number,
    options: { conditions: { ifMatch?: string; ifNoneMatch?: string }; blobHTTPHeaders: { blobContentType: string } },
  ): Promise<unknown>;
};
type Container = { getBlockBlobClient(name: string): Blob };

/**
 * Azure Blob Storage, shared by every copy of the site. Pass a container
 * client from @azure/storage-blob. The container must already exist.
 */
export function azureStore(container: unknown): ManoStore {
  const blob = (key: string) => (container as Container).getBlockBlobClient(`${key}.json`);
  const failure = (error: unknown) => error as { statusCode?: number; code?: string };
  return {
    async get(key) {
      try {
        const { etag, readableStreamBody } = await blob(key).download();
        if (!etag || !readableStreamBody) throw new Error('Azure Storage returned no etag');
        const chunks: Buffer[] = [];
        for await (const chunk of readableStreamBody) chunks.push(Buffer.from(chunk as Uint8Array));
        return { value: JSON.parse(Buffer.concat(chunks).toString('utf8')), tag: etag };
      } catch (error) {
        // ContainerNotFound must still throw.
        if (failure(error).code === 'BlobNotFound') return null;
        throw error;
      }
    },
    async set(key, value, tag) {
      const body = JSON.stringify(value);
      try {
        await blob(key).upload(body, Buffer.byteLength(body), {
          conditions: tag === null ? { ifNoneMatch: '*' } : { ifMatch: tag },
          blobHTTPHeaders: { blobContentType: 'application/json' },
        });
        return true;
      } catch (error) {
        const { statusCode, code } = failure(error);
        if (statusCode === 412 || code === 'BlobAlreadyExists') return false;
        throw error;
      }
    },
  };
}

/**
 * The visitor's address on Azure App Service and Functions. Azure appends the
 * connecting address to X-Forwarded-For; earlier entries can be forged.
 */
export function azureVisitorAddress(req: Request): string {
  const last = req.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim() ?? '';
  const ip = /^\[([^\]]+)\]/.exec(last)?.[1] ?? /^(\d+(?:\.\d+){3})(?::\d+)?$/.exec(last)?.[1] ?? last;
  const cloudflare = req.headers.get('cf-connecting-ip')?.trim();
  return (cloudflare && isCloudflare(ip) ? cloudflare : ip) || 'unknown';
}

type FunctionRequest = { url: string; method: string; headers: Iterable<[string, string]>; body: unknown };

/** Lets an Azure Functions (Node.js, v4) HTTP trigger use the handler. */
export function azureFunction(handler: (req: Request) => Promise<Response>) {
  return async (request: unknown): Promise<{ status: number; headers: Record<string, string>; body: string }> => {
    const { url, method, headers, body } = request as FunctionRequest;
    const init: RequestInit & { duplex?: 'half' } = { method, headers: [...headers] };
    // Streamed, so the size check runs before the body is loaded.
    if (body && method !== 'GET' && method !== 'HEAD') Object.assign(init, { body, duplex: 'half' });
    const res = await handler(new Request(url, init));
    return { status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() };
  };
}
