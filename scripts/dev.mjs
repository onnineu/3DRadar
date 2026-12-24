// Runs the data server and the Vite dev server together; stopping one stops both.
import { spawn } from "node:child_process";
const run = (args) => spawn(process.execPath, args, { stdio: "inherit" });
const children = [run(["--import", "tsx", "--watch", "server/index.ts"]), run(["node_modules/vite/bin/vite.js"])];
const stop = () => { for (const c of children) c.kill("SIGTERM"); };
for (const c of children) c.on("exit", (code) => { stop(); process.exitCode ??= code ?? 0; });
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
