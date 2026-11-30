import "server-only";
import type { ShopConfig } from "./config";

/**
 * WPGraphQL client of the configurator's server. The optional Basic authorization (a read-only account's
 * application password) is added here and never leaves the server. This client only reads catalog data:
 * customer carts are never created with it (they live in each customer's own WooCommerce session).
 */
export class ShopUnavailableError extends Error {
  constructor(readonly reason: string) {
    super(`WooCommerce unavailable: ${reason}`);
  }
}

export type Fetcher = (input: string, init: RequestInit) => Promise<Response>;

export interface GraphqlResult<T> {
  readonly data: T | null;
  /** Field-level errors (e.g. "No product exists with the sku"); the rest of `data` is still valid. */
  readonly errors: readonly { message: string; path?: readonly (string | number)[] }[];
}

export async function graphql<T>(
  config: ShopConfig,
  query: string,
  variables: Record<string, unknown> = {},
  fetcher: Fetcher = fetch,
): Promise<GraphqlResult<T>> {
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json" };
  if (config.auth) headers.Authorization = config.auth;
  let response: Response;
  try {
    response = await fetcher(config.graphqlUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ query, variables }),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw new ShopUnavailableError(error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network");
  }
  if (!response.ok) throw new ShopUnavailableError(`http_${response.status}`);
  const body = (await response.json().catch(() => null)) as { data?: T; errors?: { message?: unknown; path?: unknown }[] } | null;
  if (!body || typeof body !== "object") throw new ShopUnavailableError("invalid_response");
  const errors = (Array.isArray(body.errors) ? body.errors : []).map((e) => ({
    message: typeof e.message === "string" ? e.message : "error",
    ...(Array.isArray(e.path) ? { path: e.path as (string | number)[] } : {}),
  }));
  // A query-level error (no data at all) means the schema or the endpoint is not what we expect.
  if (body.data === undefined || body.data === null) throw new ShopUnavailableError(errors.length ? "query_rejected" : "no_data");
  return { data: body.data, errors };
}

/** A small TTL cache with in-flight de-duplication (one request for concurrent callers). */
export class TtlCache<V> {
  private readonly entries = new Map<string, { value: V; expires: number }>();
  private readonly pending = new Map<string, Promise<V>>();

  constructor(private readonly maxEntries = 5000) {}

  get(key: string): V | undefined {
    const e = this.entries.get(key);
    if (!e) return undefined;
    if (e.expires <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return e.value;
  }

  set(key: string, value: V, ttlMs: number): void {
    if (ttlMs <= 0) return;
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, { value, expires: Date.now() + ttlMs });
  }

  async load(key: string, ttlMs: number, loader: () => Promise<V>, fresh = false): Promise<V> {
    if (!fresh) {
      const hit = this.get(key);
      if (hit !== undefined) return hit;
    }
    const running = this.pending.get(key);
    if (running) return running;
    const promise = loader()
      .then((value) => {
        this.set(key, value, ttlMs);
        return value;
      })
      .finally(() => this.pending.delete(key));
    this.pending.set(key, promise);
    return promise;
  }

  clear(): void {
    this.entries.clear();
  }
}
