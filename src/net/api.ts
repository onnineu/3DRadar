import { get } from "../state.ts";
import { RECORDING } from "./edition.ts";
import { answer } from "./recording.ts";

/** A request to our own server. A tab that has let go of the feed asks for nothing either, so the server can sleep. */
export const api = (path: string, init?: RequestInit): Promise<Response> =>
  RECORDING ? answer(path) : get().resting ? Promise.reject(new Error("resting")) : fetch(path, init);
