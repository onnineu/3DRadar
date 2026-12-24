// The few Cloudflare types used here. The full package redefines browser globals the client needs.

interface SqlStorage { exec<T = Record<string, unknown>>(query: string, ...values: (string | number | ArrayBuffer | Uint8Array | null)[]): { toArray(): T[] } }
interface DurableObjectStorage {
  sql: SqlStorage;
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
}
interface DurableObjectState { storage: DurableObjectStorage; waitUntil(p: Promise<unknown>): void }
interface Fetcher { fetch(input: Request | string): Promise<Response> }
interface DurableObjectNamespace { idFromName(name: string): object; get(id: object, options?: { locationHint?: string }): Fetcher }
interface ServerSocket extends WebSocket { accept(): void }
declare const WebSocketPair: new () => { 0: WebSocket; 1: ServerSocket };

declare module "cloudflare:workers" {
  export abstract class DurableObject<Env> {
    constructor(ctx: DurableObjectState, env: Env);
    protected ctx: DurableObjectState;
    protected env: Env;
  }
}
