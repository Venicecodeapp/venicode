/**
 * Colour, for those who want it. NO_COLOR is the agreed way to say "none":
 * any value but an empty one turns colours off, here as in plain output.
 * Bold, dim and the inverted cursor are not colours and stay, because without
 * the cursor nobody could see where they type.
 */
export function tint(colour: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.NO_COLOR ? undefined : colour;
}
