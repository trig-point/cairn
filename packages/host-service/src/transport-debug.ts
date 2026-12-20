import { debuglog } from "node:util";

const categories = ["STREAM", "CHILD_PROCESS", "NET", "HTTP", "HTTPS", "TLS"];

export function transportDebugEnabled(environment: Readonly<NodeJS.ProcessEnv> = process.env): boolean {
  return categories.some(category => debuglog(category).enabled) ||
    /(?:^|[,\s])(?:stream|child_process|net|https?|tls)(?=$|[,\s])|\*/iu.test([environment.NODE_DEBUG, process.env.NODE_DEBUG].join(","));
}
