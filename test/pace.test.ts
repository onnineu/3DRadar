import assert from "node:assert/strict";
import { test } from "node:test";
import { Pace } from "../src/engine/pace.ts";

/** A screen of `hz` with a graphics card that needs `cost` ms for a full-resolution frame. */
function run(p: Pace, seconds: number, cost: number, hz = 60, work = 2) {
  let changes = 0, frames = 0, late = 0;
  const each = 1000 / hz;
  for (let t = 0; t < seconds * 1000; ) {
    const gap = Math.max(1, Math.ceil(Math.max(cost * p.scale ** 2, work) / each - 1e-9)) * each;
    if (p.frame(gap, work)) changes++;
    t += gap; frames++;
    if (gap > 17) late++;
  }
  return { changes, fps: frames / seconds, late };
}

test("a fast machine keeps the full resolution", () => {
  const p = new Pace();
  assert.deepEqual([run(p, 60, 6).changes, p.scale], [0, 1]);
});

test("a slow graphics card reaches 60 frames per second and stays there", () => {
  const p = new Pace();
  run(p, 15, 30);
  const after = run(p, 60, 30);
  assert.ok(after.fps > 57, `${after.fps} fps`);
  assert.ok(p.scale > 0.6, `scale ${p.scale}`);
});

test("sharpness comes back when the load goes away", () => {
  const p = new Pace();
  run(p, 15, 30);
  assert.ok(p.scale < 0.8);
  run(p, 60, 5);
  assert.equal(p.scale, 1);
});

test("nothing is given up where it does not help", () => {
  const screen = new Pace(), busy = new Pace();
  run(screen, 30, 5, 30); // the screen itself runs at 30
  assert.equal(screen.scale, 1);
  assert.equal(run(busy, 30, 5, 60, 30).changes, 0); // this thread is the slow part
});

test("a hidden tab does not count as slow", () => {
  const p = new Pace();
  for (let i = 0; i < 60; i++) assert.equal(p.frame(1000, 2), false);
  assert.equal(p.scale, 1);
});
