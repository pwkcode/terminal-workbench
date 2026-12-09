// Finder paths are data. Never forward key/control bytes or unquoted shell syntax.
export function formatPosixDrop(paths: readonly string[]): string | undefined {
  if (paths.length === 0 || paths.some(path => !path.startsWith("/") || /[\x00-\x1f\x7f-\x9f]/.test(path))) return;
  return paths.map(path => "'" + path.replace(/'/g, "'\\''") + "'").join(" ");
}

export function isInsideDropPane(
  position: {x: number; y: number},
  bounds: Pick<DOMRect, "left" | "right" | "top" | "bottom">,
): boolean {
  return position.x >= bounds.left && position.x < bounds.right
    && position.y >= bounds.top && position.y < bounds.bottom;
}
