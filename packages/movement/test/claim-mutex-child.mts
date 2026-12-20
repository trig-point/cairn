import { acquireClaimMutex } from "../src/claim-mutex.ts";

const lockPath = process.argv[2];
if (lockPath === undefined) {
  throw new Error("claim mutex child requires a lock path");
}

const lease = await acquireClaimMutex(lockPath, (holderPid) =>
  new Error(`claim mutex was busy with holder pid ${holderPid ?? "unavailable"}`),
);
process.stdout.write(`${process.pid}\n`);
process.stdin.setEncoding("utf8");
process.stdin.once("data", () => {
  void lease.release().then(
    () => process.exit(0),
    () => process.exit(1),
  );
});
