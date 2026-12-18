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
