import test from "node:test";
import assert from "node:assert/strict";
import { mapDefaults, mapFavorites, stripJson5 } from "../src/zedsettings.js";

test("zedsettings: strips comments and trailing commas (JSON5)", () => {
  const input = `{
    // agent servers
    "agent_servers": {
      "OpenCode": {
        "favorite_config_option_values": {
          "model": ["a/one", "a/two",], /* trailing comma */
        },
      },
    },
  }`;
  const parsed = JSON.parse(stripJson5(input)) as unknown;
  const favorites = mapFavorites(parsed);
  assert.deepEqual(favorites, { model: ["a/one", "a/two"] });
});

test("zedsettings: comment markers inside strings survive", () => {
  const input = `{
    // real comment
    "url": "https://example.com/x//y",
    "note": "/* not a comment */",
  }`;
  const parsed = JSON.parse(stripJson5(input)) as Record<string, string>;
  assert.equal(parsed["url"], "https://example.com/x//y");
  assert.equal(parsed["note"], "/* not a comment */");
});

test("zedsettings: merges favorites across agent servers, dedupes", () => {
  const favorites = mapFavorites({
    agent_servers: {
      OpenCode: { favorite_config_option_values: { model: ["m1", "m2"], effort: ["max"] } },
      other: { favorite_config_option_values: { model: ["m2", "m3"] } },
      broken: { favorite_config_option_values: "not-an-object" },
      noFavorites: {},
    },
  });
  assert.deepEqual(favorites, { model: ["m1", "m2", "m3"], effort: ["max"] });
});

test("zedsettings: opencode server wins for defaults, favorites merge", () => {
  const settings = {
    agent_servers: {
      "glm-acp-agent": {
        default_config_options: { model: "glm-5.3-flash", thought_level: "high" },
      },
      OpenCode: {
        default_config_options: { model: "zai-coding-plan/glm-5.3", effort: "max", mode: "plan" },
        favorite_config_option_values: { model: ["zai-coding-plan/glm-5.3"] },
      },
    },
  };
  assert.deepEqual(mapDefaults(settings), {
    model: "zai-coding-plan/glm-5.3",
    effort: "max",
    mode: "plan",
    thought_level: "high",
  });
  assert.deepEqual(mapFavorites(settings), { model: ["zai-coding-plan/glm-5.3"] });
});

test("zedsettings: missing/malformed agent_servers → no favorites", () => {
  assert.deepEqual(mapFavorites({}), {});
  assert.deepEqual(mapFavorites({ agent_servers: [] }), {});
  assert.deepEqual(mapFavorites(null), {});
  assert.deepEqual(mapFavorites(undefined), {});
});
