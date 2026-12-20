import { DatabaseSync } from "node:sqlite";

const databasePath = process.argv[2];
if (databasePath === undefined) {
  throw new Error("exclusive claim mutex child requires a database path");
}

const database = new DatabaseSync(databasePath);
database.exec("PRAGMA busy_timeout = 0");
database.exec("BEGIN EXCLUSIVE");
process.stdout.write(`${process.pid}\n`);
process.stdin.setEncoding("utf8");
process.stdin.once("data", () => {
  database.exec("ROLLBACK");
  database.close();
  process.exit(0);
});
