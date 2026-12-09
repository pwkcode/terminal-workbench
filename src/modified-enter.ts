type Key = Pick<KeyboardEvent, "type" | "key" | "ctrlKey" | "shiftKey" | "altKey" | "metaKey" | "isComposing">;

// Workbench treats Ctrl+Enter as an alias of Shift+Enter, the terminal
// multiline chord. Send a modified key, never the raw CR or LF that a
// shell could interpret as a command submission.
export function modifiedEnterSequence(event: Key): string | undefined {
  if (event.type !== "keydown" || event.key !== "Enter" || event.isComposing
      || event.altKey || event.metaKey || event.shiftKey === event.ctrlKey) return;
  return "\x1b[13;2u";
}
