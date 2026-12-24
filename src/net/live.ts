import { decodeFrame, type ClientMessage, type ClosedMessage, type Frame, type StatusMessage } from "../../shared/protocol.ts";
import { get, set } from "../state.ts";
import { RECORDING } from "./edition.ts";

/** WebSocket link to the server, with automatic reconnection. */
export class LiveLink {
  private ws: WebSocket | null = null;
  private attempts = 0;
  private lastView = "";
  private view: ClientMessage | null = null;
  private selection: ClientMessage | null = null;
  /** Server clock minus local clock, ms. */
  clockOffset = 0;
  private offsets: number[] = [];
  private heard = 0;
  private away: ReturnType<typeof setTimeout> | undefined;

  constructor(private onFrame: (f: Frame) => void) {
    addEventListener("online", () => this.connect());
    setInterval(() => {
      // Status arrives every 3 s; a long silence means the socket is dead even if the browser has not noticed.
      if (this.ws?.readyState === WebSocket.OPEN && Date.now() - this.heard > 15000) this.ws.close();
    }, 5000);
    // Repeating the view tells the server this browser is still there.
    setInterval(() => { if (this.view) this.post(this.view); }, 30_000);
    // A tab nobody has looked at for five minutes lets go of the feed and picks it up again when shown.
    document.addEventListener("visibilitychange", () => {
      clearTimeout(this.away);
      if (document.hidden) this.away = setTimeout(() => { set({ resting: true }); this.ws?.close(); }, 5 * 60_000);
      else if (!get().closed) { set({ resting: false }); this.connect(); }
    });
  }

  connect() {
    if (RECORDING || get().resting) return;
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) return;
    set({ link: { state: this.attempts ? "lost" : "connecting", since: Date.now(), attempts: this.attempts } });
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/live`);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onopen = () => {
      this.attempts = 0;
      this.heard = Date.now();
      set({ link: { state: "open", since: Date.now(), attempts: 0 } });
      if (this.view) this.post(this.view);
      if (this.selection) this.post(this.selection);
    };
    ws.onmessage = (e) => {
      this.heard = Date.now();
      if (typeof e.data === "string") {
        const m = JSON.parse(e.data) as StatusMessage | ClosedMessage;
        if (m.type === "closed") return set({ closed: m, resting: true });
        this.sync(m.time);
        set({ status: m });
      } else {
        const { frame } = decodeFrame(e.data as ArrayBuffer);
        this.sync(frame.time);
        this.onFrame(frame);
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (get().resting) { this.attempts = 0; return; }
      this.attempts++;
      set({ link: { state: "lost", since: Date.now(), attempts: this.attempts } });
      setTimeout(() => this.connect(), Math.min(15000, 800 * 1.7 ** Math.min(this.attempts, 6)));
    };
  }

  /** The least-delayed recent message gives the best clock estimate. */
  private sync(serverMs: number) {
    this.offsets.push(serverMs - Date.now());
    if (this.offsets.length > 30) this.offsets.shift();
    this.clockOffset = Math.max(...this.offsets);
  }

  private post(m: ClientMessage) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }
  setView(lat: number, lon: number, radiusNm: number, active: boolean) {
    const m: ClientMessage = { type: "view", lat: +lat.toFixed(2), lon: +lon.toFixed(2), radiusNm: Math.round(radiusNm), active };
    const key = active ? JSON.stringify(m) : "off";
    if (key === this.lastView) return;
    this.lastView = key;
    this.view = m;
    this.post(m);
  }
  select(icao: number | null) {
    this.selection = { type: "select", icao };
    this.post(this.selection);
  }
}
