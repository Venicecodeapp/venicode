/**
 * The environment a shell command gets.
 *
 * The agent's own process holds VENICE_API_KEY and whatever else the user
 * exported. A command the model writes can print any of it, and the output
 * goes straight back into the conversation. So secrets are taken out first:
 * anything named like a credential, and anything of Venice's.
 */
const SECRET_NAME = /(?:^|_)(?:API_?KEY|KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|CREDENTIALS?|AUTH|COOKIE|SESSION|PRIVATE|SIGNING)(?:_|$)/i;

/** Names that look like credentials but are only pointers the shell needs. */
const KEEP = new Set(["SSH_AUTH_SOCK"]);

export function scrubEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (!KEEP.has(name) && (name.startsWith("VENICE_") || SECRET_NAME.test(name))) continue;
    out[name] = value;
  }
  return out;
}
