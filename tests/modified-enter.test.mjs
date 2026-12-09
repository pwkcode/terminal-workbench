import assert from "node:assert/strict";
import test from "node:test";
import { modifiedEnterSequence } from "../src/modified-enter.ts";

const enter = { type: "keydown", key: "Enter", ctrlKey: false,
  shiftKey: false, altKey: false, metaKey: false, isComposing: false };

test("Ctrl and Shift Enter both request multiline without a submit byte", () => {
  assert.equal(modifiedEnterSequence({ ...enter, ctrlKey: true }), "\x1b[13;2u");
  assert.equal(modifiedEnterSequence({ ...enter, shiftKey: true }), "\x1b[13;2u");
});

test("enter, other combinations, IME and keyup keep their prior behavior", () => {
  for (const fields of [{}, { ctrlKey: true, shiftKey: true }, { ctrlKey: true, altKey: true },
    { ctrlKey: true, metaKey: true }, { ctrlKey: true, isComposing: true },
    { ctrlKey: true, type: "keyup" }, { ctrlKey: true, key: "j" }]) {
    assert.equal(modifiedEnterSequence({ ...enter, ...fields }), undefined);
  }
});
