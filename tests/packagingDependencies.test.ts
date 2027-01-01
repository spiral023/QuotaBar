import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

it("keeps a similarly named sibling when ASAR excludes a nested directory", async () => {
  const asar: typeof import("@electron/asar") = load("@electron/asar");
  const source = join(homedir(), "filtered archive");
  const archive = join(homedir(), "filtered.asar");
  for (const dir of ["cache", "cache-data"]) {
    mkdirSync(join(source, "nested", dir), { recursive: true });
    writeFileSync(join(source, "nested", dir, "entry.txt"), dir);
  }
  await asar.createPackageWithOptions(source, archive, {
    globOptions: { cwd: source, ignore: "nested/cache/**" },
  });
  const entries = asar.listPackage(archive, { isPack: false }).map(name => name.replaceAll("\\", "/"));
  expect(entries).toContain("/nested/cache-data/entry.txt");
  expect(entries).not.toContain("/nested/cache/entry.txt");
});

it("round-trips an archive through the tar APIs used by the packaging tools", async () => {
  const pack: typeof import("tar") = createRequire(load.resolve("app-builder-lib"))("tar");
  const unpack: typeof import("tar") = createRequire(load.resolve("node-gyp"))("tar");
  const cwd = join(homedir(), "archive source");
  const destination = join(homedir(), "archive output");
  const file = join(homedir(), "build.tar");
  mkdirSync(join(cwd, "nested"), { recursive: true });
  mkdirSync(destination);
  writeFileSync(join(cwd, "nested", "file.txt"), "build data");
  await pack.create({ cwd, file, portable: true, prefix: "build" }, ["nested"]);
  await unpack.extract({ cwd: destination, file, strip: 1 });
  expect(readFileSync(join(destination, "nested", "file.txt"), "utf8")).toBe("build data");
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
