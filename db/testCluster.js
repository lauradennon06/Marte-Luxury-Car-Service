import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";

// Each caller gets an independent cluster. No environment connection defaults,
// no TCP listener, and no database created beyond initdb's own defaults.
export function startTestCluster() {
  const dir = `.p${randomBytes(3).toString("hex")}`;
  const host = resolve(dir);
  const data = `${dir}/data`;
  const run = (bin, args) => execFileSync(bin, args, {
    env: { PATH: process.env.PATH, LC_ALL: "C" },
    encoding: "utf8",
  });
  mkdirSync(dir, { mode: 0o700 });
  try {
    run("initdb", ["-D", data, "-U", "tester", "--auth-local=trust", "--auth-host=reject",
      "-E", "UTF8", "--no-sync"]);
    appendFileSync(`${data}/postgresql.conf`, `
listen_addresses = ''
unix_socket_directories = '${host.replaceAll("'", "''")}'
port = 5432
neon.endpoint_id = 'ep-tiny-moon-bm1e3r19'
neon.branch_id = 'br-bold-block-bm2csgrc'
`);
    run("pg_ctl", ["-D", data, "-l", `${dir}/log`, "-w", "start"]);
  } catch (error) {
    rmSync(dir, { recursive: true });
    throw error;
  }
  return {
    host,
    stop() {
      run("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]);
      rmSync(dir, { recursive: true });
    },
  };
}
