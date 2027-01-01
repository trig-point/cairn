#!/usr/bin/env node
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readCurrentRunner } from "./host-deploy-pointer.mts";

const root = dirname(fileURLToPath(import.meta.url));
const { runner } = readCurrentRunner(root);
process.argv[1] = runner;
process.env.CAIRN_DEPLOY_START_ROOT = root;
await import(pathToFileURL(runner).href);
