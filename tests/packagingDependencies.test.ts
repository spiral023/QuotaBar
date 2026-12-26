import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const load = createRequire(import.meta.url);

it("packs nested files and dotfiles through ASAR's promisified glob callback", async () => {
  const asar: typeof import("@electron/asar") = load("@electron/asar");
  const source = join(homedir(), "archive input");
  const archive = join(homedir(), "test.asar");
  mkdirSync(join(source, "nested"), { recursive: true });
  writeFileSync(join(source, "nested", ".config"), "included");

  await asar.createPackage(source, archive);
  expect(asar.extractFile(archive, join("nested", ".config")).toString()).toBe("included");
});

it("supports the synchronous and callback glob calls used by rimraf 2", async () => {
  const glob = createRequire(load.resolve("rimraf"))("glob");
  const cwd = join(homedir(), "cleanup");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "item.tmp"), "");
  writeFileSync(join(cwd, "keep.txt"), "");
  expect(glob.hasMagic("*.tmp")).toBe(true);
  expect(glob.hasMagic("{item,other}.tmp")).toBe(true);
  expect(glob.sync("{item,other}.tmp", { cwd })).toEqual(["item.tmp"]);
  expect(glob.hasMagic("keep.txt")).toBe(false);
  expect(glob.sync("*.tmp", { cwd })).toEqual(["item.tmp"]);
  const matches = await new Promise<string[]>((resolve, reject) => {
    glob("*.tmp", { cwd }, (error: Error | null, files: string[]) => error ? reject(error) : resolve(files));
  });
  expect(matches).toEqual(["item.tmp"]);
});
