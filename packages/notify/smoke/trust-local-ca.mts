import { readFileSync } from "node:fs";
import { getCACertificates, setDefaultCACertificates } from "node:tls";


const argumentIndex = process.argv.indexOf("--notification-smoke-ca");
const path = argumentIndex < 0 ? undefined : process.argv[argumentIndex + 1];
if (path === undefined) throw new Error("notification smoke CA path missing");
setDefaultCACertificates([...getCACertificates("default"), readFileSync(path, "utf8")]);
