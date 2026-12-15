// Runs wrangler with wrangler.local.jsonc (your deployment's ids, gitignored) when it exists.
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

const config = existsSync("wrangler.local.jsonc") ? ["--config", "wrangler.local.jsonc"] : [];
const [command, ...rest] = process.argv.slice(2);
const result = spawnSync("npx", ["wrangler", command, ...config, ...rest], { stdio: "inherit", shell: process.platform === "win32" });
process.exit(result.status ?? 1);
