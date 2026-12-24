import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { ROOT } from "./config.ts";
import { setReference } from "./reference.ts";

const json = (n: string) => JSON.parse(readFileSync(join(ROOT, "public/ref", n), "utf8"));
const table = (n: string) => gunzipSync(readFileSync(join(ROOT, "data", n)));

setReference({
  airports: json("airports.json").airports, airlines: json("airlines.json"), types: json("types.json"),
  routes: table("routes.txt.gz"), registry: table("registry.csv.gz"),
});
