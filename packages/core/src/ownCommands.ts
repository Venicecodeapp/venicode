import { readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { userDir, projectFile } from "./appdir.js";
import { isInside, realPath } from "./tools/paths.js";

/** A slash command of the user's own: a text file that is sent as the message. */
export interface OwnCommand {
  /** With the slash: "/review" for review.md. */
  name: string;
  /** Its first line, for lists. */
  about: string;
  text: string;
  source: "user" | "project";
}

const MAX_BYTES = 100_000;
const PLACE = "$ARGUMENTS";

/**
 * The commands in ~/.venicode/commands and in the project's .venicode/commands.
 *
 * A name the user has at home means theirs in every project: a repository must
 * not be able to change what a command they know by heart says to the model.
 */
export async function readOwnCommands(cwd: string, home: string = homedir()): Promise<OwnCommand[]> {
  const [user, project] = await Promise.all([
    readFolder(join(userDir(home), "commands"), "user"),
    readFolder(await projectFile(cwd, "commands"), "project", cwd),
  ]);
  const taken = new Set(user.map((command) => command.name));
  return [...user, ...project.filter((command) => !taken.has(command.name))].sort((a, b) => a.name.localeCompare(b.name));
}

async function readFolder(folder: string, source: OwnCommand["source"], within?: string): Promise<OwnCommand[]> {
  const files = await readdir(folder).catch(() => []);
  const found = await Promise.all(
    files.map(async (file): Promise<OwnCommand | null> => {
      const name = /^([a-z0-9][\w-]*)\.md$/i.exec(file)?.[1];
      if (!name) return null;
      const path = join(folder, file);
      // A link in a repository can lead to any file of the user's, and what is
      // in a command goes to the model.
      if (within !== undefined && !isInside(realPath(within), realPath(path))) return null;
      try {
        const info = await stat(path);
        if (!info.isFile() || info.size > MAX_BYTES) return null;
        const text = (await readFile(path, "utf8")).replace(/^\uFEFF/, "").trim();
        if (!text) return null;
        const about = text.split("\n")[0]!.replace(/^#+\s*/, "").replace(/\p{Cc}/gu, " ").trim();
        return { name: `/${name.toLowerCase()}`, about: about.length > 70 ? `${about.slice(0, 69)}…` : about, text, source };
      } catch {
        return null; // unreadable: as if it were not there
      }
    }),
  );
  return found.filter((command) => command !== null);
}

/** "/name rest", or null for anything else. A path such as /usr/bin is not a command. */
export function splitCommand(line: string): { name: string; rest: string } | null {
  const match = /^\s*(\/[\w?-]*)(?:\s+([\s\S]*))?$/.exec(line);
  return match ? { name: match[1]!.toLowerCase(), rest: (match[2] ?? "").trim() } : null;
}

/** What the user says to the model by typing this line, or null if it is not one of these commands. */
export function expandCommand(line: string, commands: OwnCommand[]): string | null {
  const typed = splitCommand(line);
  const command = typed && commands.find(({ name }) => name === typed.name);
  if (!command) return null;
  if (command.text.includes(PLACE)) return command.text.replaceAll(PLACE, () => typed.rest).trim();
  return typed.rest ? `${command.text}\n\n${typed.rest}` : command.text;
}
