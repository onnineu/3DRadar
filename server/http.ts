export class HttpError extends Error {
  constructor(public status: number, message: string, public retryAfter: number | null = null) {
    super(message);
  }
}

/** A pause that does not keep a Node process alive on its own. */
export const sleep = (ms: number) => new Promise<void>((r) => { (setTimeout(r, ms) as { unref?: () => void }).unref?.(); });

export const UA = "flight-radar-3d/1.0";

export async function request(url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<Response> {
  const { timeoutMs = 15000, headers, ...rest } = init;
  let res: Response;
  try {
    res = await fetch(url, { ...rest, headers: { "user-agent": UA, ...headers }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    const cause = (e as { cause?: { code?: string; message?: string } }).cause;
    const why = (e as Error).name === "TimeoutError" ? `no answer within ${timeoutMs / 1000}s` : (cause?.code ?? cause?.message ?? (e as Error).message);
    throw new HttpError(0, `${new URL(url).host}: ${why}`);
  }
  if (!res.ok) {
    const retry = Number(res.headers.get("x-rate-limit-retry-after-seconds") ?? res.headers.get("retry-after"));
    await res.body?.cancel().catch(() => {});
    throw new HttpError(res.status, `${new URL(url).host}: HTTP ${res.status}`, Number.isFinite(retry) && retry > 0 ? retry : null);
  }
  return res;
}

export const getJson = async <T>(url: string, init?: RequestInit & { timeoutMs?: number }): Promise<T> => (await request(url, init)).json() as Promise<T>;

/** Cache an async value for `ttl` ms, sharing one in-flight request and serving stale on failure. */
export function cached<T>(ttl: number, load: () => Promise<T>) {
  let value: { at: number; data: T } | null = null;
  let pending: Promise<T> | null = null;
  let retryAt = 0;
  let error: Error | null = null;
  return async (): Promise<{ data: T; at: number }> => {
    if (value && Date.now() - value.at < ttl) return value;
    if (Date.now() < retryAt) {
      if (value) return value;
      throw error!;
    }
    pending ??= load().finally(() => (pending = null));
    try {
      value = { at: Date.now(), data: await pending };
    } catch (e) {
      error = e as Error;
      retryAt = Date.now() + 30000;
      if (!value) throw e;
    }
    return value;
  };
}
