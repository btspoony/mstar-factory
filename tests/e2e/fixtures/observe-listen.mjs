// Test-only preload: records every `net.Server` listen attempt in this process before delegating, so
// a startup that binds despite the guard leaves evidence instead of passing on an empty log.
import { appendFileSync } from "node:fs";
import { Server } from "node:net";

const attempts = process.env.MSTAR_OBSERVE_LISTEN_LOG;
const installed = process.env.MSTAR_OBSERVE_LISTEN_READY;
const listen = Server.prototype.listen;

if (attempts !== undefined && installed !== undefined) {
  Server.prototype.listen = function observedListen(...args) {
    const [first] = args;
    const target =
      typeof first === "number" ? `port ${first}` : typeof first === "string" ? `path ${first}` : "options";
    appendFileSync(attempts, `listen ${target}\n`);
    return listen.apply(this, args);
  };
  if (Server.prototype.listen === listen) throw new Error("observe-listen: the wrapper was not installed");
  appendFileSync(installed, "wrapped\n");
}
