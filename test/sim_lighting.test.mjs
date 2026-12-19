import test from "node:test";
import assert from "node:assert/strict";
import vec3 from "vec3";
import { SimWorldGrid } from "./sim/world_grid.mjs";

test("simulation light agrees with a fresh scan after roof and emitter changes in each dimension", () => {
  const world = new SimWorldGrid({ preset: "blank" });
  const pos = vec3(-0.25, 64, 2.5);
  const check = (dim, sky, light) => {
    const first = world.blockAt(pos, dim);
    first.skyLight = first.light = -1;
    const b = world.blockAt(pos, dim);
    assert.notEqual(first, b);
    assert.equal(b.skyLight, world.computeSkyLight(pos.x, pos.y, pos.z, dim));
    assert.equal(b.light, world.computeBlockLight(pos.x, pos.y, pos.z, dim));
    assert.equal(b.skyLight, sky);
    assert.equal(b.light, light);
  };
  check("overworld", 15, 0);
  world.setBlock(-1, 66, 2, "stone");
  check("overworld", 12, 0);
  world.setBlock(-3, 64, 2, "torch");
  check("overworld", 12, 12);
  check("the_nether", 0, 0);
  world.setBlock(-2, 64, 2, "lava", { dim: "the_nether" });
  check("the_nether", 0, 14);
  check("overworld", 12, 12);
  world.setBlock(-3, 64, 2, "air");
  world.setBlock(-1, 66, 2, "air");
  check("overworld", 15, 0);
  check("the_nether", 0, 14);
  check("the_end", 0, 0);
});

test("simulation light cache is bounded while traveling and preserves exact sky and block values", () => {
  const world = new SimWorldGrid({ preset: "procedural_survival", seed: 202 });
  for (let x = -40; x <= 40; x++) {
    for (let z = -30; z <= 30; z++) {
      const y = 64 + ((x + z) % 4);
      const b = world.blockAt(vec3(x, y, z));
      assert.equal(b.skyLight, world.computeSkyLight(x, y, z));
      assert.equal(b.light, world.computeBlockLight(x, y, z));
    }
  }
  assert.ok(world._lightCache.size <= 4096);
});
