// The Worker on a local port for the installer's run on a real Windows machine
// (.github/workflows/installer.yml): the harness Miniflare (alice is a member of rosa, root is an
// admin), kept up until the process is stopped. Prints one JSON line when it listens:
// {url, member, admin, nobody}: alice's session (as a browser's cookie and as a Bearer token),
// root's, and bob's (he can sign in but is in no client).
//
//   node test/serve-pc.mjs [port]
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { mint } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
await build({ absWorkingDir: root, entryPoints: ["src/index.ts"], bundle: true, format: "esm", external: ["cloudflare:workers"], logLevel: "warning", outfile: ".test/index.mjs" });

const { mf } = await start({ port: Number(process.argv[2] ?? 8787) });
const url = (await mf.ready).toString().replace(/\/$/, "");
const session = (id) => mint({ sub: String(id), exp: NOW + 24 * 3600_000, ep: 0 }, SECRET);
process.stdout.write(JSON.stringify({ url, member: await session(1), admin: await session(3), nobody: await session(2) }) + "\n");
setInterval(() => {}, 1 << 30); // until stopped
