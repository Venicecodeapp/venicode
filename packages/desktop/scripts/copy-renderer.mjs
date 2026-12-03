import { cp, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const from = resolve(here, "../src/renderer");
const to = resolve(here, "../dist/renderer");

await mkdir(to, { recursive: true });
for (const file of ["index.html", "styles.css"]) {
  await cp(resolve(from, file), resolve(to, file));
}
// The mask is the product's main signal; ship it with the window.
await cp(resolve(here, "../../../brand/mark.svg"), resolve(to, "mark.svg"));
console.log("renderer assets copied");
