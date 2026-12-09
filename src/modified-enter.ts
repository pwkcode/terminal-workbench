type Key = Pick<KeyboardEvent, "type" | "key" | "ctrlKey" | "shiftKey" | "altKey" | "metaKey" | "isComposing">;

// Keep these keys distinct from the ordinary CR sent by bare Enter.
// These are CSI-u encodings, not a remap to Ctrl+J or a forced submission.
export function modifiedEnterSequence(event: Key): string | undefined {
  if (event.type !== "keydown" || event.key !== "Enter" || event.isComposing
      || event.altKey || event.metaKey || event.shiftKey === event.ctrlKey) return;
  return event.ctrlKey ? "\x1b[13;5u" : "\x1b[13;2u";
}
