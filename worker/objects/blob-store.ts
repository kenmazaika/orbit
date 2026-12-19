// Blob storage wrapper for Files (ARCHITECTURE.md §2).
//
// Precedence: env.ORBIT_FILES_BLOB_STORE (test double / in-memory) ->
// env.ORBIT_FILES_BUCKET (Cloudflare R2 binding) -> null (503 storage_unavailable).
// There is deliberately no D1 production fallback: a second storage path would
// hide the 2 MB row ceiling and double the surface.

export type BlobStore = {
  put(key: string, bytes: Uint8Array, mime: string): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
};

export function blobStorageKey(workspaceId: string, sha256: string): string {
  return `ws/${workspaceId}/blobs/${sha256.slice(0, 2)}/${sha256}`;
}

/** True for R2's "put: Reduce your concurrent request rate for the same object. (10058)". */
export function isConcurrentPutError(error: any): boolean {
  const message = String(error?.message ?? error ?? '');
  return /10058/.test(message) || /concurrent request rate for the same object/i.test(message);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes.slice().buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/**
 * Store content-addressed blob bytes, tolerating concurrent writers for one key.
 *
 * R2 rejects overlapping puts to the same key with 10058. Because the key is
 * content-addressed, a concurrent writer is storing identical bytes, so after a
 * rejected put we wait for the object to appear and accept it only when its
 * bytes hash to `sha256` — a version must never point at missing or corrupt
 * bytes. Returns 'written' or 'present' only when `key` holds exactly those bytes.
 */
export async function putBlobOnce(store: BlobStore, key: string, bytes: Uint8Array, mime: string, sha256: string):
  Promise<'written' | 'present' | 'failed'> {
  const holds = async () => {
    const existing = await store.get(key).catch(() => null);
    if (!existing || existing.length !== bytes.length) return false;
    return (await sha256Hex(existing)) === sha256;
  };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await store.put(key, bytes, mime);
      return 'written';
    } catch (error) {
      if (!isConcurrentPutError(error)) return 'failed';
      // Another racer is winning the write; give it time to land, then verify.
      for (const delay of [10, 30, 80, 160]) {
        await sleep(delay);
        if (await holds()) return 'present';
      }
    }
  }
  return 'failed';
}

export function blobStorageKind(env: any): string {
  if (env?.ORBIT_FILES_BLOB_STORE) return 'memory';
  if (env?.ORBIT_FILES_BUCKET) return 'r2';
  return 'none';
}

function toBytes(value: any): Uint8Array | null {
  if (value == null) return null;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

export function resolveBlobStore(env: any): BlobStore | null {
  const local = env?.ORBIT_FILES_BLOB_STORE;
  if (local && typeof local.put === 'function' && typeof local.get === 'function') {
    return {
      async put(key: string, bytes: Uint8Array, mime: string) {
        await local.put(key, bytes, mime);
      },
      async get(key: string) {
        const raw = await local.get(key);
        if (typeof raw?.arrayBuffer === 'function') {
          return new Uint8Array(await raw.arrayBuffer());
        }
        return toBytes(raw);
      },
      async delete(key: string) {
        if (typeof local.delete === 'function') await local.delete(key);
      },
    };
  }
  const bucket = env?.ORBIT_FILES_BUCKET;
  if (bucket && typeof bucket.put === 'function' && typeof bucket.get === 'function') {
    return {
      async put(key: string, bytes: Uint8Array, mime: string) {
        await bucket.put(key, bytes, { httpMetadata: { contentType: mime } });
      },
      async get(key: string) {
        const object = await bucket.get(key);
        if (!object) return null;
        if (typeof object.arrayBuffer === 'function') return new Uint8Array(await object.arrayBuffer());
        if (object.body && typeof object.body.getReader === 'function') {
          const buf = await new Response(object.body).arrayBuffer();
          return new Uint8Array(buf);
        }
        return null;
      },
      async delete(key: string) {
        if (typeof bucket.delete === 'function') await bucket.delete(key);
      },
    };
  }
  return null;
}
