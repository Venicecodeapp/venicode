/**
 * What a first task still waits for, in words, or null when nothing is
 * missing. Both are named at once: told only about the folder, the user
 * chooses one and is then told about the key.
 */
export function missingSetup(config: { hasApiKey: boolean; cwd: string }): string | null {
  const steps = [
    config.hasApiKey ? null : "add your Venice API key",
    config.cwd ? null : "choose a project folder",
  ].filter((step) => step !== null);
  if (steps.length === 0) return null;
  return `Not sent yet. First ${steps.join(" and ")}. Your message stays in the box.`;
}

/**
 * Whether a key press in the message box sends the message. Enter sends and
 * Shift+Enter starts a new line, as in other chat windows; with Ctrl or ⌘ it
 * sends too, as it always did here. Never while an input method is composing:
 * there Enter chooses a word, and the message is not finished.
 */
export function sendsMessage(event: { key: string; shiftKey: boolean; altKey: boolean; isComposing: boolean; keyCode?: number }): boolean {
  if (event.key !== "Enter" || event.shiftKey || event.altKey) return false;
  // 229 is what some browsers report for a key that an input method took.
  return !event.isComposing && event.keyCode !== 229;
}
