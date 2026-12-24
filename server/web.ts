import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Express, NextFunction, Request as Q, Response as R } from "express";
import { WebSocket, WebSocketServer } from "ws";
import type { ClosedMessage } from "../shared/protocol.ts";
import { takeKey } from "./key.ts";
import { failure, type Peer, type Service } from "./service.ts";

interface Options {
  /** Hosts with limited hours: what to say instead of serving, or null while open. */
  closed?: () => ClosedMessage | null;
  /** Hosts that let the app hand over an adsb.lol key: where to keep it. */
  saveKey?: (key: string) => Promise<void>;
  /** Which connections to accept. */
  admit?: (q: IncomingMessage) => boolean;
  joined?: () => void;
  left?: () => void;
}

/** The close code that tells the app not to come back by itself. */
export const CLOSED = 4003;

/** Puts the service on a Node HTTP server: JSON under /api and the live feed on /live. */
export function web(app: Express, service: Service, o: Options = {}): { server: Server; clients: Set<WebSocket> } {
  app.use("/api", async (q, res) => {
    const closed = o.closed?.();
    if (closed) return void res.status(503).json({ error: "This month's viewing hours are used up." });
    const url = new URL(q.originalUrl, "http://localhost");
    const r = url.pathname === "/api/key" && o.saveKey && q.method === "POST"
      ? o.admit && !o.admit(q) ? Response.json({ error: "Open the app itself instead." }, { status: 403 }) : await takeKey(service, await body(q), o.saveKey)
      : await service.api(url);
    res.status(r.status);
    r.headers.forEach((v, k) => res.set(k, v));
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  app.use((err: Error, _q: Q, res: R, _n: NextFunction) => {
    const f = failure(err);
    if (res.headersSent) return void res.end();
    res.status(f.status).json({ error: f.message });
  });

  const server = createServer(app);
  const wss = new WebSocketServer({ server, path: "/live", maxPayload: 4096, verifyClient: ({ req }: { req: IncomingMessage }) => o.admit?.(req) ?? true, perMessageDeflate: { threshold: 2048, zlibDeflateOptions: { level: 3 } } });
  const alive = new WeakSet<WebSocket>();
  wss.on("connection", (ws) => {
    ws.on("error", () => ws.terminate());
    const closed = o.closed?.();
    if (closed) { ws.send(JSON.stringify(closed)); return ws.close(CLOSED); }
    const peer: Peer = { send: (d) => { if (ws.readyState === WebSocket.OPEN) ws.send(d); }, backlog: () => ws.bufferedAmount };
    alive.add(ws);
    o.joined?.();
    service.join(peer);
    ws.on("pong", () => alive.add(ws));
    ws.on("message", (data, binary) => { if (!binary) service.hear(peer, String(data)); });
    ws.on("close", () => { service.leave(peer); o.left?.(); });
  });
  setInterval(() => {
    for (const ws of wss.clients) {
      if (!alive.delete(ws)) ws.terminate();
      else ws.ping();
    }
  }, 30_000).unref();
  return { server, clients: wss.clients };
}

/** The first few kilobytes of a request body as text. */
async function body(q: IncomingMessage) {
  let text = "";
  for await (const part of q) if ((text += part).length > 4000) break;
  return text;
}
