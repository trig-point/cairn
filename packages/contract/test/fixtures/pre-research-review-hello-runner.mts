#!/usr/bin/env node
import { parsePreChangeHello } from "./pre-research-review-hello.mts";
const hello = process.argv[2];
if (hello === undefined) throw new Error("Missing connector hello");
process.stdout.write(JSON.stringify(parsePreChangeHello(hello)));
