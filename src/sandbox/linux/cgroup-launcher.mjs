import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, writeSync } from "node:fs";

const cgroupProcsPath = process.argv[2];
if (typeof cgroupProcsPath !== "string" || cgroupProcsPath.length === 0) {
  process.exit(120);
}

let payload;
try {
  const raw = readFileSync(0, "utf8");
  payload = JSON.parse(raw);
} catch {
  process.exit(121);
}

if (
  typeof payload !== "object" ||
  payload === null ||
  typeof payload.command !== "string" ||
  !Array.isArray(payload.args) ||
  payload.args.some((arg) => typeof arg !== "string" || arg.includes("\u0000"))
) {
  process.exit(122);
}

try {
  // Put this trusted launcher into the delegated cgroup before creating any
  // untrusted process. All children inherit the cgroup membership.
  writeFileSync(cgroupProcsPath, String(process.pid));
  writeSync(3, "READY\n");
} catch {
  process.exit(123);
}

const child = spawn(payload.command, payload.args, {
  cwd: "/",
  env: {
    PATH: "/usr/bin:/bin",
    LANG: "C",
    LC_ALL: "C",
  },
  // FD 4 contains the compiled seccomp cBPF program. Preserve it through
  // prlimit's exec so Bubblewrap can consume it with --seccomp 4.
  stdio: ["ignore", "inherit", "inherit", "ignore", 4],
  detached: false,
});

let finished = false;
const finish = (code) => {
  if (finished) return;
  finished = true;
  process.exitCode = code;
};

child.once("error", () => finish(127));
child.once("close", (code) => finish(Number.isInteger(code) ? code : 1));

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    try {
      child.kill(signal);
    } catch {
      // cgroup.kill remains the authoritative process-tree termination path.
    }
  });
}
