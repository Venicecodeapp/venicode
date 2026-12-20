import type { Message } from "@veniceapp/venice";

/** What the model is told about a call that never ran. */
export const INTERRUPTED =
  "Error: interrupted before this ran, so nothing was done. Check the state of things before trying again.";

/**
 * Calls the history asked for but never answered.
 *
 * The provider rejects a conversation where an assistant's tool_calls are not
 * each followed by a reply, and keeps rejecting it on every later request: one
 * process killed mid-tool used to make a ridotto unusable for good. Returns
 * the ids missing after the *last* assistant request, which is the only place
 * an append-only record can still mend.
 */
export function unansweredCalls(messages: Message[]): string[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "tool") continue;
    if (m.role !== "assistant" || !m.tool_calls?.length) return [];
    const answered = new Set(messages.slice(i + 1).map((r) => r.tool_call_id));
    return m.tool_calls.map((c) => c.id).filter((id) => !answered.has(id));
  }
  return [];
}

/**
 * The same history with every tool exchange complete: a missing reply is
 * filled in right after its request, and a reply whose request is gone is
 * dropped. For damage deeper in a record than the end, which cannot be fixed
 * on disk but must not be sent.
 */
export function repairExchanges(messages: Message[]): Message[] {
  const out: Message[] = [];
  let open: { ids: Set<string>; names: Map<string, string> } | null = null;

  const close = () => {
    if (!open) return;
    for (const id of open.ids) {
      out.push({ role: "tool", tool_call_id: id, name: open.names.get(id) ?? "tool", content: INTERRUPTED });
    }
    open = null;
  };

  for (const m of messages) {
    if (m.role === "tool") {
      if (open && m.tool_call_id && open.ids.has(m.tool_call_id)) {
        open.ids.delete(m.tool_call_id);
        out.push(m);
      }
      // A reply with no open request is dropped: the provider would refuse it.
      continue;
    }
    close();
    out.push(m);
    if (m.role === "assistant" && m.tool_calls?.length) {
      open = {
        ids: new Set(m.tool_calls.map((c) => c.id)),
        names: new Map(m.tool_calls.map((c) => [c.id, c.function.name])),
      };
    }
  }
  close();
  return out;
}

/** Resolves with the promise, or with `fallback` the moment the signal aborts. */
export function unlessAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined, fallback: T): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(fallback);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => resolve(fallback);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}
