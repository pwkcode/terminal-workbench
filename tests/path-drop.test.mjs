import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { formatPosixDrop, isInsideDropPane } from "../src/path-drop.ts";

test("multiple Finder paths are literal zsh words, including Thai, spaces, and punctuation", () => {
  const paths = ["/tmp/งาน โปรเจกต์/🎮", "/tmp/it's; $(printf bad) `x` \\ !", "/tmp/[-n]"];
  const formatted = formatPosixDrop(paths);
  const result = spawnSync(process.env.TEST_POSIX_SHELL ?? "/bin/sh",
    ["-c", "printf '%s\\0' " + formatted], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, paths.join("\0") + "\0");
  assert.match(formatted, /^'/);
  assert.doesNotMatch(formatted, /[\r\n]/);
});

test("unsafe paths are rejected atomically and cannot send key/control bytes", () => {
  for (const bad of ["relative", "", "/tmp/a\nb", "/tmp/a\rb", "/tmp/a\tb", "/tmp/\x1b", "/tmp/\x00", "/tmp/\x9b"]) {
    assert.equal(formatPosixDrop(["/tmp/ok", bad]), undefined);
  }
  assert.equal(formatPosixDrop([]), undefined);
});

test("a drop uses top-left DOM points and excludes the sidebar and edges", () => {
  const bounds = {left: 220, right: 900, top: 39, bottom: 580};
  assert.equal(isInsideDropPane({x: 221, y: 40}, bounds), true);
  assert.equal(isInsideDropPane({x: 219, y: 40}, bounds), false);
  assert.equal(isInsideDropPane({x: 300, y: 38}, bounds), false);
  assert.equal(isInsideDropPane({x: 900, y: 40}, bounds), false);
  assert.equal(isInsideDropPane({x: 300, y: 580}, bounds), false);
});
