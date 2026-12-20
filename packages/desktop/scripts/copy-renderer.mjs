import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const from = resolve(here, "../src/renderer");
const to = resolve(here, "../dist/renderer");

await mkdir(to, { recursive: true });
for (const file of ["index.html", "styles.css"]) {
  await cp(resolve(from, file), resolve(to, file));
}
// The mask is the product's main signal; ship it with the window. It is drawn
// in currentColor, which an <img> cannot inherit and resolves to black: on the
// app's dark ink that is invisible, so the copy is painted in the paper colour.
const mark = await readFile(resolve(here, "../../../brand/mark.svg"), "utf8");
await writeFile(resolve(to, "mark.svg"), mark.replaceAll('fill="currentColor"', 'fill="#F2EBDD"'));
console.log("renderer assets copied");
