import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Test helpers for native Cargo cache fixtures.
 *
 * A fixture runs Cargo under a scratch `HOME`. A Rustup `cargo` proxy reads
 * `$HOME/.rustup`, finds no toolchain there and syncs the stable channel over
 * the network. These helpers pin the proxy to the toolchain the host already
 * has, and point every Rustup download host at a local endpoint that refuses
 * all requests and counts them (#1398).
 *
 * Lifecycle scope: each call returns a value owned by one test. Nothing here
 * keeps module-scope state.
 */

export type RustupPin = { rustupHome: string; toolchain: string };

/** The toolchain a Rustup `cargo` proxy would run on the host, or null when `cargo` is not a proxy. */
export function hostRustupPin(
  cargo: string,
  hostHome: string,
  hostEnv: NodeJS.ProcessEnv,
  run: (command: string, args: string[]) => string = (command, args) =>
    execFileSync(command, args, { env: hostEnv, encoding: "utf8", timeout: 30_000 }),
): RustupPin | null {
  // A proxy has `rustup` beside its real file. Homebrew's proxy is not a link to `rustup`.
  if (!existsSync(join(dirname(realpathSync(cargo)), "rustup"))) return null;
  const rustup = join(dirname(cargo), "rustup");
  const name = run(rustup, ["show", "active-toolchain"]).trim().split(/\s+/)[0];
  if (!name) return null;
  return { rustupHome: hostEnv.RUSTUP_HOME || join(hostHome, ".rustup"), toolchain: name };
}

export type DistributionOutage = {
  url: string;
  /** Requests the endpoint has received; 0 means no build tried to download a toolchain. */
  requests: () => number;
  stop: () => void;
};

const SERVER = `const http=require("node:http"),fs=require("node:fs");
http.createServer((q,r)=>{fs.appendFileSync(process.argv[1],q.method+" "+q.url+"\\n");r.statusCode=503;r.end()})
.listen(0,"127.0.0.1",function(){console.log(this.address().port)})`;

/** Start a loopback endpoint that answers 503 and logs each request line to `log`. */
export async function startDistributionOutage(log: string): Promise<DistributionOutage> {
  appendFileSync(log, "");
  const child = spawn(process.execPath, ["-e", SERVER, log], { stdio: ["ignore", "pipe", "inherit"] });
  const port = await new Promise<string>((resolve, reject) => {
    child.once("error", reject);
    child.stdout.once("data", (chunk) => resolve(String(chunk).trim()));
    child.once("exit", (code) => reject(new Error(`outage endpoint exited with ${code}`)));
  });
  return {
    url: `http://127.0.0.1:${port}`,
    requests: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0),
    stop: () => {
      child.removeAllListeners("exit");
      child.kill();
    },
  };
}

/** Environment overrides that keep a Rustup proxy on the host toolchain and off the network. */
export function provisionedRustupEnv(pin: RustupPin | null, outage: Pick<DistributionOutage, "url">) {
  return {
    ...(pin ? { RUSTUP_HOME: pin.rustupHome, RUSTUP_TOOLCHAIN: pin.toolchain } : {}),
    RUSTUP_AUTO_INSTALL: "0",
    RUSTUP_DIST_SERVER: outage.url,
    RUSTUP_UPDATE_ROOT: outage.url,
  };
}
