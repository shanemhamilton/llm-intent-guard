import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const project = fileURLToPath(new URL("..", import.meta.url));

function setup(...args) {
  const result = spawnSync(process.execPath, ["examples/setup.mjs", ...args], {
    cwd: project,
    encoding: "utf8",
  });
  assert.ifError(result.error);
  return result;
}

test("setup gives a questionnaire with deployment profiles and safety choices", () => {
  const result = setup();
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  for (const term of [
    "examples/support.json",
    "examples/action.json",
    "bounded",
    "rag",
    "action",
    "followUps",
    "authority",
    "retention",
    "allowSideEffects",
    "timeout",
    "rollback",
  ]) {
    assert.ok(result.stdout.includes(term), term);
  }
});

test("setup reproducibly validates the support and action policies", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "intent-setup-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const reordered = join(directory, "reordered.json");
  for (const path of ["examples/support.json", "examples/action.json"]) {
    const input = JSON.parse(await readFile(join(project, path), "utf8"));
    const result = setup(path);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), input);
    await writeFile(
      reordered,
      JSON.stringify(Object.fromEntries(Object.entries(input).reverse())),
    );
    assert.equal(setup(reordered).stdout, result.stdout);
  }
});

test("setup reports invalid JSON, fields, and policy conflicts without echoing input", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "intent-setup-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const sensitive = "private-value-marker";
  const filename = join(directory, `${sensitive}.json`);
  const action = JSON.parse(
    await readFile(join(project, "examples/action.json"), "utf8"),
  );

  for (const [input, diagnostic] of [
    [null, /could not read/i],
    [
      JSON.stringify(action).replace(
        '"allowSideEffects":true',
        '"allowSideEffects":false,"allowSideEffects":true',
      ),
      /duplicate/i,
    ],
    [`{${sensitive}`, /valid JSON/],
    [JSON.stringify({ ...action, [sensitive]: sensitive }), /unknown|unexpected|key/i],
    [JSON.stringify({ ...action, profile: sensitive }), /profile/i],
    [JSON.stringify({ ...action, allowSideEffects: false }), /side effect opt-in/i],
  ]) {
    if (input !== null) await writeFile(filename, input);
    const result = setup(filename);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, diagnostic);
    assert.ok(!result.stderr.includes(sensitive));
  }
});
