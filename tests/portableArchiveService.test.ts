import AdmZip from "adm-zip";
import { appVersion } from "../src/shared/appVersion";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { access, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { afterEach, describe, expect, it } from "vitest";
import { ZipFile as YazlZipFile } from "yazl";
import {
  type ArchiveEntryMetadata,
  isPortableArchivePath,
  MAX_ARCHIVE_ENTRIES,
  MAX_ARCHIVE_FILE_SIZE,
  parseArchiveManifest,
  validateZipEntryMetadata,
  verifyArchiveEntryBytes,
} from "../src/portable/archiveManifest";
import { withNamedPortableRootLock, withPortableRootLock } from "../src/portable/rootLock";
import {
  applyPendingImport,
  createFullBackup,
  exportPortableData,
  privateBackupWriterPolicy,
  stagePortableImport,
} from "../src/portable/archiveService";
import { preflightPortableZip } from "../src/portable/streamingZip";
import { PortableUsageStore } from "../src/portable/usageStore";
import { ingestPortableUsage } from "../src/portable/ingestion";
import { MAX_COMPRESSED_PORTABLE_ARCHIVE_SIZE } from "../src/portable/streamingZip";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "quotabar-archive-service-"));
  roots.push(root);
  return root;
}

async function put(root: string, relativePath: string, data: string): Promise<void> {
  const target = path.join(root, ...relativePath.split("/"));
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, data, "utf8");
}

function portableEventLine(seed: string, occurredAt: string): string {
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  return `${JSON.stringify({
    schemaVersion: 1,
    id: hash(`event:${seed}`),
    provider: "claude",
    occurredAt,
    model: "claude-sonnet-4",
    projectName: "QuotaBar",
    sessionKey: hash(`session:${seed}`),
    source: "claude-log",
    synthetic: false,
    inputTokens: 10,
    outputTokens: 20,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    reasoningOutputTokens: 0,
  })}\n`;
}

function portableQuotaLine(seed: string, fetchedAt: string, padding = ""): string {
  return `${JSON.stringify({
    kind: "snapshot",
    provider: seed.includes("codex") ? "codex" : "claude",
    status: "ok",
    planType: `pro${padding}`,
    windows: [],
    fetchedAt,
  })}\n`;
}

async function writeSyntheticZip(target: string, addEntries: (zip: YazlZipFile) => void): Promise<void> {
  const zip = new YazlZipFile();
  addEntries(zip);
  const writing = pipeline(zip.outputStream, createWriteStream(target));
  zip.end();
  await writing;
}

describe("portable archive service", () => {
  it("counts a mirrored Claude request once across export, import, and restart", async () => {
    const root = await tempRoot();
    const targetHome = path.join(root, "B");
    const source = path.join(root, "A", ".quotabar-win");
    const target = path.join(targetHome, ".quotabar-win");
    const archive = path.join(root, "transfer.zip");
    const request = (sessionId: string, hour: number) => JSON.stringify({
      sessionId, requestId: "private-request", timestamp: new Date(Date.UTC(2026, 6, 1, hour)).toISOString(),
      costUSD: 0.25, message: { id: "private-message", model: "claude-sonnet-4", usage: { input_tokens: 100, output_tokens: 20 } },
    }) + "\n";
    const ingest = (app: string) => ingestPortableUsage({
      store: new PortableUsageStore(path.join(app, "usage")), protectExistingHistory: true,
      claudeProjectsDirs: [path.join(path.dirname(app), "projects")], codexSessionsDirs: [],
    });
    await put(source, "settings.json", "{}");
    await put(target, "settings.json", "{}");
    await put(path.dirname(source), "projects/original.jsonl", request("original", 1));
    expect(await ingest(source)).toMatchObject({ inserted: 1, errors: [] });
    await exportPortableData(source, archive);
    const zip = new AdmZip(archive);
    expect(parseArchiveManifest(zip.readFile("manifest.json")!)).toMatchObject({ formatVersion: 2, usageSchemaVersion: 1 });
    for (const entry of zip.getEntries()) expect(entry.getData().toString()).not.toMatch(/private-request|private-message|claudeClaims/);
    await stagePortableImport(archive, target, targetHome);
    await applyPendingImport(target);
    await put(targetHome, "projects/original.jsonl", request("original", 1));
    await put(targetHome, "projects/mirror.jsonl", request("mirror", 2));
    for (let pass = 0; pass < 2; pass++) {
      expect(await ingest(target)).toMatchObject({ inserted: 0, updated: 0, errors: [] });
    }
    const store = new PortableUsageStore(path.join(target, "usage"));
    expect(await store.read()).toMatchObject([{ inputTokens: 100, outputTokens: 20, costUSD: 0.25 }]);
    expect(await store.readDaily("UTC")).toMatchObject([{ count: 1, reportEvent: { costUSD: 0.25 } }]);
  });

  it("round-trips an older event alongside known short and one-hour cache writes", async () => {
    const root = await tempRoot();
    const source = path.join(root, "A", ".quotabar-win");
    const targetHome = path.join(root, "B");
    const target = path.join(targetHome, ".quotabar-win");
    const archive = path.join(root, "mixed.zip");
    const partition = "usage/events/2026-07.jsonl";
    const old = JSON.parse(portableEventLine("old", "2026-07-01T10:00:00.000Z"));
    const short = JSON.parse(portableEventLine("short", "2026-07-01T11:00:00.000Z"));
    const mix = JSON.parse(portableEventLine("mixed", "2026-07-01T12:00:00.000Z"));
    const rows = [
      { ...old, cacheCreationTokens: 10 },
      { ...short, cacheCreationTokens: 40, cacheCreation1hTokens: 0 },
      { ...mix, cacheCreationTokens: 90, cacheCreation1hTokens: 60 },
    ];
    const bytes = rows.map(row => JSON.stringify(row) + "\n").join("");
    await put(source, partition, bytes);
    await put(source, "settings.json", "{}");
    await put(target, "settings.json", "{}");
    await exportPortableData(source, archive);
    expect((await stagePortableImport(archive, target, targetHome)).pending).toBe(true);
    expect((await applyPendingImport(target)).applied).toBe(true);
    expect(await readFile(path.join(target, partition), "utf8")).toEqual(bytes);
    const store = new PortableUsageStore(path.join(target, "usage"));
    expect(await store.read()).toEqual(rows);
    const days = await store.readDaily("UTC");
    expect(days.reduce((n, d) => n + d.reportEvent.cacheCreationTokens, 0)).toBe(140);
  });

  it("exports canonical usage without derived daily rollups or their invalidation marker", async () => {
    const root = await tempRoot();
    const appDir = path.join(root, ".quotabar-win");
    await put(appDir, "settings.json", "{}");
    await put(appDir, "usage/events/2026-01.jsonl", portableEventLine("daily-cache", "2026-01-01T01:00:00.000Z"));
    expect(await new PortableUsageStore(path.join(appDir, "usage")).readDaily("UTC")).toHaveLength(1);
    const archive = path.join(root, "portable.zip");
    await exportPortableData(appDir, archive);
    const names = new AdmZip(archive).getEntries().map((entry) => entry.entryName);
    expect(names).toContain("usage/events/2026-01.jsonl");
    expect(names.some((name) => name.includes("daily-rollups"))).toBe(false);
  });

  it("removes proxy credentials and machine-bound proxy configuration from portable settings", async () => {
    const root = await tempRoot();
    const appDir = path.join(root, ".quotabar-win");
    const archivePath = path.join(root, "portable.zip");
    const credential = "portable-proxy-secret";
    await put(appDir, "settings.json", JSON.stringify({
      costWindow: "7d",
      proxy: { mode: "manual", url: `http://user:${credential}@proxy.internal:8080` },
    }));

    await exportPortableData(appDir, archivePath);

    const archiveBytes = await readFile(archivePath);
    expect(archiveBytes.includes(Buffer.from(credential))).toBe(false);
    const settings = JSON.parse(new AdmZip(archivePath).getEntry("settings.json")!.getData().toString("utf8"));
    expect(settings.costWindow).toBe("7d");
    expect(settings.proxy).toEqual({ mode: "auto", url: "" });
  });

  it("rejects a checksum-valid archive with an invalid usage event before creating backup or pending files", async () => {
    const root = await tempRoot();
    const source = path.join(root, "source", ".quotabar-win");
    const targetHome = path.join(root, "target");
    const target = path.join(targetHome, ".quotabar-win");
    const archivePath = path.join(root, "malformed.zip");
    await put(source, "settings.json", "{}");
    await put(target, "settings.json", "{}");
    await exportPortableData(source, archivePath);
    const zip = new AdmZip(archivePath);
    const invalid = Buffer.from(`${JSON.stringify({ schemaVersion: 1, id: "not-a-hash" })}\n`);
    zip.addFile("usage/events/2026-07.jsonl", invalid);
    const manifestEntry = zip.getEntry("manifest.json")!;
    const manifest = JSON.parse(manifestEntry.getData().toString("utf8"));
    manifest.entries.push({
      path: "usage/events/2026-07.jsonl",
      size: invalid.byteLength,
      sha256: createHash("sha256").update(invalid).digest("hex"),
    });
    manifest.entries.sort((left: { path: string }, right: { path: string }) => left.path.localeCompare(right.path, "en"));
    manifestEntry.setData(Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
    zip.writeZip(archivePath);

    await expect(stagePortableImport(archivePath, target, targetHome)).rejects.toThrow("Portable data import failed");
    await expect(access(path.join(target, ".portable-import.pending.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(path.join(targetHome, "QuotaBar Backups"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("exports only existing portable files with verified manifest checksums", async () => {
    const root = await tempRoot();
    const appDir = path.join(root, "Alice", ".quotabar-win");
    const archivePath = path.join(root, "portable.zip");
    await put(appDir, "usage/store-metadata.json", "{\"schemaVersion\":1}");
    await put(appDir, "usage/events/2026-07.jsonl", "portable-event\n");
    await put(appDir, "quota/2026-07.jsonl", "portable-quota\n");
    const key = "codex:" + "a".repeat(64);
    await put(appDir, "live-accounts.json", JSON.stringify({ aliases: { [key]: "Private studio" }, pin: key }));
    await put(appDir, "settings.json", "{\"claudeRoots\":[\"C:/Users/Alice/.claude\"]}");
    await put(appDir, "usage/ingest-state.json", "source-secret");
    await put(appDir, "debug/events.jsonl", "debug-secret");
    await put(appDir, "cache/prices.json", "cache-secret");
    await put(appDir, "auth.json", "auth-secret");
    await put(appDir, "quotabar.log", "log-secret");

    const result = await exportPortableData(appDir, archivePath);

    expect(result.path).toBe(archivePath);
    expect(result.fileCount).toBe(4);
    const zip = new AdmZip(archivePath);
    const names = zip.getEntries().map((entry) => entry.entryName).sort();
    expect(names).toEqual([
      "manifest.json",
      "quota/2026-07.jsonl",
      "settings.json",
      "usage/events/2026-07.jsonl",
      "usage/store-metadata.json",
    ]);
    const manifest = parseArchiveManifest(zip.getEntry("manifest.json")!.getData());
    expect(manifest.quotaBarVersion).toBe(appVersion);
    for (const entry of zip.getEntries()) {
      expect(entry.getData().toString()).not.toContain("Private studio");
      expect(entry.getData().toString()).not.toContain(key);
    }
    for (const entry of manifest.entries) {
      verifyArchiveEntryBytes(entry, zip.getEntry(entry.path)!.getData());
    }
    await expect(readFile(`${archivePath}.partial`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("creates and verifies a private full backup without exposing file contents", async () => {
    const root = await tempRoot();
    const appDir = path.join(root, ".quotabar-win");
    const backupPath = path.join(root, "QuotaBar Backups", "backup.zip");
    await put(appDir, "settings.json", "settings-secret");
    await put(appDir, "debug/events.jsonl", "debug-secret");
    await put(appDir, "quotabar.log", "log-secret");

    const result = await createFullBackup(appDir, backupPath);

    expect(result).toEqual({ path: backupPath, fileCount: 3, totalBytes: 37 });
    const zip = new AdmZip(backupPath);
    expect(zip.getEntries().map((entry) => entry.entryName).sort()).toEqual([
      "debug/events.jsonl",
      "quotabar.log",
      "settings.json",
    ]);
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it("rejects full-backup destinations equal to or below the app directory", async () => {
    const root = await tempRoot();
    const appDir = path.join(root, ".quotabar-win");
    await put(appDir, "quota/2026-07.jsonl", "quota-data\n");
    const destinations = [
      appDir,
      path.join(appDir, "backup.zip"),
      path.join(appDir, "quota", "backup.zip"),
    ];
    await put(appDir, "quota/backup.zip.partial", "keep-partial");

    for (const destination of destinations) {
      await expect(createFullBackup(appDir, destination)).rejects.toThrow("QuotaBar backup failed");
      if (destination !== appDir) await expect(access(destination)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(await readFile(path.join(appDir, "quota/backup.zip.partial"), "utf8")).toBe("keep-partial");
    const sibling = path.join(root, "QuotaBar Backups", "accepted.zip");
    await expect(createFullBackup(appDir, sibling)).resolves.toMatchObject({ path: sibling, fileCount: 2 });
  });

  it("rejects a full-backup destination below a junction parent", async () => {
    const root = await tempRoot();
    const appDir = path.join(root, ".quotabar-win");
    const outside = path.join(root, "outside");
    const linkedBackupDir = path.join(root, "QuotaBar Backups");
    await put(appDir, "settings.json", "{}");
    await mkdir(outside);
    await symlink(outside, linkedBackupDir, "junction");

    await expect(createFullBackup(appDir, path.join(linkedBackupDir, "backup.zip")))
      .rejects.toThrow("QuotaBar backup failed");
    await expect(access(path.join(outside, "backup.zip"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("stages Alice data for Bob, sanitizes machine paths, and applies only managed files", async () => {
    const root = await tempRoot();
    const alice = path.join(root, "Alice", ".quotabar-win");
    const bobHome = path.join(root, "Bob");
    const bob = path.join(bobHome, ".quotabar-win");
    const portableZip = path.join(root, "alice.zip");
    const aliceEvent = portableEventLine("alice", "2026-07-01T00:00:00.000Z");
    await put(alice, "usage/events/2026-07.jsonl", aliceEvent);
    await put(alice, "settings.json", JSON.stringify({
      claudeRoots: ["C:/Users/Alice/.claude"],
      codexHomes: ["C:/Users/Alice/.codex"],
      costWindow: "7d",
    }));
    await exportPortableData(alice, portableZip);
    const bobEvent = portableEventLine("bob", "2026-06-01T00:00:00.000Z");
    await put(bob, "usage/events/2026-06.jsonl", bobEvent);
    await put(bob, "usage/ingest-state.json", "bob-ingest");
    await put(bob, "quotabar.log", "keep-log");
    await put(bob, "debug/events.jsonl", "keep-debug");
    await put(bob, "cache/prices.json", "keep-cache");

    const staged = await stagePortableImport(portableZip, bob, bobHome);

    expect(staged.pending).toBe(true);
    expect(path.dirname(staged.backupPath)).toBe(path.join(root, "Bob", "QuotaBar Backups"));
    expect(new AdmZip(staged.backupPath).getEntry("quotabar.log")!.getData().toString()).toBe("keep-log");
    expect(await readFile(path.join(bob, "usage/events/2026-06.jsonl"), "utf8")).toBe(bobEvent);

    const applied = await applyPendingImport(bob);

    expect(applied.applied).toBe(true);
    expect(await readFile(path.join(bob, "usage/events/2026-07.jsonl"), "utf8")).toBe(aliceEvent);
    await expect(readFile(path.join(bob, "usage/events/2026-06.jsonl"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse(await readFile(path.join(bob, "usage/ingest-state.json"), "utf8"))).toEqual({
      schemaVersion: 2,
      sources: {},
    });
    const settings = JSON.parse(await readFile(path.join(bob, "settings.json"), "utf8"));
    expect(settings.claudeRoots).toEqual([]);
    expect(settings.codexHomes).toEqual([]);
    expect(settings.costWindow).toBe("7d");
    expect(JSON.stringify(settings)).not.toContain("Alice");
    expect(await readFile(path.join(bob, "quotabar.log"), "utf8")).toBe("keep-log");
    expect(await readFile(path.join(bob, "debug/events.jsonl"), "utf8")).toBe("keep-debug");
    expect(await readFile(path.join(bob, "cache/prices.json"), "utf8")).toBe("keep-cache");
    expect(await applyPendingImport(bob)).toEqual({ applied: false, fileCount: 0, totalBytes: 0 });
  });

  it("rejects a corrupt archive before staging and keeps errors free of archive contents", async () => {
    const root = await tempRoot();
    const source = path.join(root, "source", ".quotabar-win");
    const targetHome = path.join(root, "target");
    const target = path.join(targetHome, ".quotabar-win");
    const validZip = path.join(root, "valid.zip");
    const corruptZip = path.join(root, "contains-super-secret.zip");
    await put(source, "usage/events/events.jsonl", "super-secret-archive-content");
    await put(target, "settings.json", "{}");
    await exportPortableData(source, validZip);
    const zip = new AdmZip(validZip);
    zip.getEntry("usage/events/events.jsonl")!.setData(Buffer.from("tampered"));
    zip.writeZip(corruptZip);

    let message = "";
    try {
      await stagePortableImport(corruptZip, target, targetHome);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe("Portable data import failed");
    expect(message).not.toContain("super-secret");
    await expect(access(path.join(target, ".portable-import.pending.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await fsPromises.readdir(targetHome)).filter((name) => name.includes("portable-import"))).toEqual([]);
  });

  it("rejects unexpected entries and unsupported manifest versions without staging writes", async () => {
    const root = await tempRoot();
    const source = path.join(root, "source", ".quotabar-win");
    const targetHome = path.join(root, "target");
    const target = path.join(targetHome, ".quotabar-win");
    const validZip = path.join(root, "valid.zip");
    await put(source, "settings.json", "{}");
    await put(target, "settings.json", "{}");
    await exportPortableData(source, validZip);

    const unexpectedZip = path.join(root, "unexpected.zip");
    const unexpected = new AdmZip(validZip);
    unexpected.addFile("auth.json", Buffer.from("secret-token"));
    unexpected.writeZip(unexpectedZip);
    await expect(stagePortableImport(unexpectedZip, target, targetHome)).rejects.toThrow("Portable data import failed");

    const unsupportedZip = path.join(root, "unsupported.zip");
    const unsupported = new AdmZip(validZip);
    const manifestEntry = unsupported.getEntry("manifest.json")!;
    const manifest = JSON.parse(manifestEntry.getData().toString("utf8"));
    manifest.formatVersion = 999;
    manifestEntry.setData(Buffer.from(JSON.stringify(manifest)));
    unsupported.writeZip(unsupportedZip);
    await expect(stagePortableImport(unsupportedZip, target, targetHome)).rejects.toThrow("Unsupported archive manifest");
    expect(await fsPromises.readdir(targetHome)).toEqual([".quotabar-win"]);

    await expect(access(path.join(target, ".portable-import.pending.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await fsPromises.readdir(targetHome)).filter((name) => name.includes("portable-import"))).toEqual([]);
  });

  it("rejects symlinked application data and removes the destination partial", async () => {
    const root = await tempRoot();
    const appDir = path.join(root, ".quotabar-win");
    const outside = path.join(root, "outside-secret");
    const archivePath = path.join(root, "portable.zip");
    await put(appDir, "settings.json", "{}");
    await put(outside, "events.jsonl", "outside-secret");
    await symlink(outside, path.join(appDir, "quota"), "junction");

    await expect(exportPortableData(appDir, archivePath)).rejects.toThrow("Portable data export failed");
    await expect(access(archivePath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(`${archivePath}.partial`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("restores originals byte-for-byte when a managed rename fails", async () => {
    const root = await tempRoot();
    const source = path.join(root, "source", ".quotabar-win");
    const targetHome = path.join(root, "target");
    const target = path.join(targetHome, ".quotabar-win");
    const archivePath = path.join(root, "portable.zip");
    const newData = portableEventLine("new", "2026-08-01T00:00:00.000Z");
    const oldData = portableEventLine("old", "2026-06-01T00:00:00.000Z");
    await put(source, "usage/events/2026-08.jsonl", newData);
    await put(source, "settings.json", "{\"costWindow\":\"7d\"}");
    await put(target, "usage/events/2026-06.jsonl", oldData);
    await put(target, "settings.json", "{\"costWindow\":\"30d\"}");
    await put(target, "quotabar.log", "keep-log");
    await exportPortableData(source, archivePath);
    await stagePortableImport(archivePath, target, targetHome);
    let injected = false;
    const rename = async (from: Parameters<typeof fsPromises.rename>[0], to: Parameters<typeof fsPromises.rename>[1]) => {
      if (String(from).endsWith(path.join("usage", "events", "2026-06.jsonl")) && String(to).includes(".rollback")) {
        injected = true;
        throw new Error("rename-super-secret");
      }
      return fsPromises.rename(from, to);
    };

    await expect(applyPendingImport(target, { rename })).rejects.toMatchObject({
      message: "Portable data apply failed",
      rollbackOutcome: "completed",
    });
    expect(injected).toBe(true);
    expect(await readFile(path.join(target, "usage/events/2026-06.jsonl"), "utf8")).toBe(oldData);
    await expect(access(path.join(target, "usage/events/2026-08.jsonl"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(target, "settings.json"), "utf8")).toBe("{\"costWindow\":\"30d\"}");
    expect(await readFile(path.join(target, "quotabar.log"), "utf8")).toBe("keep-log");
  });

  it("resumes an interrupted pending import idempotently", async () => {
    const root = await tempRoot();
    const source = path.join(root, "source", ".quotabar-win");
    const targetHome = path.join(root, "target");
    const target = path.join(targetHome, ".quotabar-win");
    const archivePath = path.join(root, "portable.zip");
    const newData = portableEventLine("resume-new", "2026-08-01T00:00:00.000Z");
    await put(source, "usage/events/2026-08.jsonl", newData);
    await put(target, "usage/events/2026-06.jsonl", portableEventLine("resume-old", "2026-06-01T00:00:00.000Z"));
    await exportPortableData(source, archivePath);
    await stagePortableImport(archivePath, target, targetHome);
    const pending = JSON.parse(await readFile(path.join(target, ".portable-import.pending.json"), "utf8"));
    const staging = path.join(targetHome, pending.stagingDirectory);
    const rollback = path.join(targetHome, pending.rollbackDirectory);
    await mkdir(path.join(rollback, "usage/events"), { recursive: true });
    await fsPromises.rename(path.join(target, "usage/events/2026-06.jsonl"), path.join(rollback, "usage/events/2026-06.jsonl"));
    await fsPromises.rename(path.join(staging, "usage/events/2026-08.jsonl"), path.join(target, "usage/events/2026-08.jsonl"));

    await expect(applyPendingImport(target)).resolves.toMatchObject({ applied: true });
    expect(await readFile(path.join(target, "usage/events/2026-08.jsonl"), "utf8")).toBe(newData);
    await expect(access(path.join(target, "usage/events/2026-06.jsonl"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects missing or corrupt referenced backups before any apply rename", async () => {
    for (const corruption of ["missing", "corrupt"] as const) {
      const root = await tempRoot();
      const source = path.join(root, "source", ".quotabar-win");
      const targetHome = path.join(root, `target-${corruption}`);
      const target = path.join(targetHome, ".quotabar-win");
      const archivePath = path.join(root, `${corruption}.zip`);
      await put(source, "settings.json", "{}");
      await put(target, "settings.json", "{\"costWindow\":\"7d\"}");
      await exportPortableData(source, archivePath);
      const staged = await stagePortableImport(archivePath, target, targetHome);
      if (corruption === "missing") await rm(staged.backupPath);
      else {
        const replacement = await readFile(staged.backupPath);
        replacement[Math.floor(replacement.length / 2)] ^= 0xff;
        await writeFile(staged.backupPath, replacement);
      }
      let renames = 0;
      const rename: typeof fsPromises.rename = async (from, to) => {
        renames += 1;
        return fsPromises.rename(from, to);
      };

      await expect(applyPendingImport(target, { rename })).rejects.toMatchObject({
        message: "Portable data apply failed",
        rollbackOutcome: "not-attempted",
      });
      expect(renames).toBe(0);
      expect(await readFile(path.join(target, "settings.json"), "utf8")).toBe("{\"costWindow\":\"7d\"}");
    }
  });

  it("rejects oversized or extended pending metadata before managed renames", async () => {
    for (const variant of ["oversized", "extra", "reserved-name", "backup-total"] as const) {
      const root = await tempRoot();
      const source = path.join(root, "source", ".quotabar-win");
      const targetHome = path.join(root, `target-${variant}`);
      const target = path.join(targetHome, ".quotabar-win");
      const archivePath = path.join(root, `${variant}.zip`);
      await put(source, "settings.json", "{}");
      await put(target, "settings.json", "{\"costWindow\":\"7d\"}");
      await exportPortableData(source, archivePath);
      const staged = await stagePortableImport(archivePath, target, targetHome);
      const pendingPath = path.join(target, ".portable-import.pending.json");
      if (variant === "oversized") await writeFile(pendingPath, "x".repeat(64 * 1024 + 1), "utf8");
      else {
        const pending = JSON.parse(await readFile(pendingPath, "utf8"));
        if (variant === "extra") pending.extra = true;
        else if (variant === "reserved-name") {
          pending.backup.fileName = "CON.zip";
          await fsPromises.rename(staged.backupPath, path.join(path.dirname(staged.backupPath), "CON.zip"));
        } else pending.backup.expandedTotalBytes += 1;
        await writeFile(pendingPath, JSON.stringify(pending), "utf8");
      }
      let renames = 0;
      const rename: typeof fsPromises.rename = async (from, to) => {
        renames += 1;
        return fsPromises.rename(from, to);
      };

      await expect(applyPendingImport(target, { rename })).rejects.toThrow("Portable data apply failed");
      expect(renames).toBe(0);
      expect(await readFile(path.join(target, "settings.json"), "utf8")).toBe("{\"costWindow\":\"7d\"}");
    }
  });

  it("waits for both usage and quota store locks before taking an export snapshot", async () => {
    for (const managedRoot of ["usage", "quota"] as const) {
      const root = await tempRoot();
      const appDir = path.join(root, `.quotabar-${managedRoot}`);
      const archivePath = path.join(root, `${managedRoot}.zip`);
      const managedFile = managedRoot === "usage" ? "usage/events/2026-07.jsonl" : "quota/2026-07.jsonl";
      await put(appDir, managedFile, `${managedRoot}-data\n`);
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => { release = resolve; });
      let locked!: () => void;
      const acquired = new Promise<void>((resolve) => { locked = resolve; });
      const holder = withPortableRootLock(path.join(appDir, managedRoot), async () => {
        locked();
        await barrier;
      });
      await acquired;
      let completed = false;
      const exporting = exportPortableData(appDir, archivePath).then(() => { completed = true; });
      await new Promise((resolve) => setTimeout(resolve, 75));
      expect(completed).toBe(false);
      release();
      await Promise.all([holder, exporting]);
      expect(new AdmZip(archivePath).getEntry(managedFile)!.getData().toString())
        .toBe(`${managedRoot}-data\n`);
    }
  });

  it("waits for migration and ingestion transactions before exporting", async () => {
    for (const lockName of [".portable-migration.lock", ".portable-ingestion.lock"] as const) {
      const root = await tempRoot();
      const appDir = path.join(root, `.quotabar-${lockName}`);
      const archivePath = path.join(root, `${lockName}.zip`);
      await put(appDir, "usage/events/2026-07.jsonl", "event\n");
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => { release = resolve; });
      let acquired!: () => void;
      const ready = new Promise<void>((resolve) => { acquired = resolve; });
      const holder = withNamedPortableRootLock(path.join(appDir, "usage"), lockName, async () => {
        acquired();
        await barrier;
      });
      await ready;
      let completed = false;
      const exporting = exportPortableData(appDir, archivePath).then(() => { completed = true; });
      await new Promise((resolve) => setTimeout(resolve, 75));
      expect(completed).toBe(false);
      release();
      await Promise.all([holder, exporting]);
      expect(completed).toBe(true);
    }
  });

  it("waits for both store locks before applying a pending import", async () => {
    for (const managedRoot of ["usage", "quota"] as const) {
      const root = await tempRoot();
      const source = path.join(root, "source", ".quotabar-win");
      const targetHome = path.join(root, `target-${managedRoot}`);
      const target = path.join(targetHome, ".quotabar-win");
      const archivePath = path.join(root, `${managedRoot}-apply.zip`);
      await put(source, "settings.json", "{\"costWindow\":\"7d\"}");
      await put(target, "settings.json", "{\"costWindow\":\"30d\"}");
      await exportPortableData(source, archivePath);
      await stagePortableImport(archivePath, target, targetHome);
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => { release = resolve; });
      let locked!: () => void;
      const acquired = new Promise<void>((resolve) => { locked = resolve; });
      const holder = withPortableRootLock(path.join(target, managedRoot), async () => {
        locked();
        await barrier;
      });
      await acquired;
      let completed = false;
      const applying = applyPendingImport(target).then(() => { completed = true; });
      await new Promise((resolve) => setTimeout(resolve, 75));
      expect(completed).toBe(false);
      release();
      await Promise.all([holder, applying]);
      expect(JSON.parse(await readFile(path.join(target, "settings.json"), "utf8")).costWindow).toBe("7d");
    }
  });

  it("rejects adversarial entry metadata from the central directory", () => {
    const meta = (entryName: string, overrides: Partial<ArchiveEntryMetadata> = {}): ArchiveEntryMetadata => ({
      entryName, isDirectory: entryName.endsWith("/"), size: 1, compressedSize: 1,
      flags: 0, method: 0, madeBy: 0, attributes: 0, ...overrides,
    });
    const cases: Array<{ name: string; entries: ArchiveEntryMetadata[] }> = [
      { name: "traversal", entries: [meta("../auth.json")] },
      // Backslash names never reach this check: yauzl (strictFileNames) rejects them while reading.
      { name: "case duplicate", entries: [meta("settings.json"), meta("SETTINGS.json")] },
      { name: "file directory collision", entries: [meta("usage/events"), meta("usage/events/x.jsonl")] },
      { name: "oversized file", entries: [meta("settings.json", { size: MAX_ARCHIVE_FILE_SIZE + 1 })] },
      {
        name: "expanded total",
        entries: Array.from({ length: 17 }, (_, index) => meta(`usage/events/${index}.jsonl`, {
          size: MAX_ARCHIVE_FILE_SIZE,
          compressedSize: MAX_ARCHIVE_FILE_SIZE,
        })),
      },
      { name: "entry count", entries: Array.from({ length: MAX_ARCHIVE_ENTRIES + 1 }, (_, index) => meta(`usage/events/${index}.jsonl`)) },
    ];
    for (const item of cases) expect(() => validateZipEntryMetadata(item.entries), item.name).toThrow();
    expect(isPortableArchivePath("auth.json")).toBe(false);
  });

  it("rejects ZIP64 entries in the streaming preflight before any import artifact", async () => {
    const root = await tempRoot();
    const archivePath = path.join(root, "zip64.zip");
    await writeSyntheticZip(archivePath, (zip) => {
      zip.addBuffer(Buffer.from("{}"), "settings.json", { forceZip64Format: true } as Partial<import("yazl").FileOptions>);
    });
    const targetHome = path.join(root, "target");
    const target = path.join(targetHome, ".quotabar-win");

    await expect(preflightPortableZip(archivePath)).rejects.toThrow("Unsupported ZIP64 archive entry");
    await expect(stagePortableImport(archivePath, target, targetHome)).rejects.toThrow("Portable data import failed");
    await expect(access(targetHome)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("leaves a nonexistent target tree untouched when archive preflight fails", async () => {
    const root = await tempRoot();
    const archivePath = path.join(root, "unexpected.zip");
    await writeSyntheticZip(archivePath, (zip) => {
      zip.addBuffer(Buffer.from("{}"), "auth.json", { compress: false });
    });
    const targetHome = path.join(root, "empty-target");
    const target = path.join(targetHome, ".quotabar-win");

    await expect(stagePortableImport(archivePath, target, targetHome)).rejects.toThrow("Portable data import failed");
    expect(await fsPromises.readdir(root)).toEqual(["unexpected.zip"]);
  });

  it("rejects an oversized compressed source before target locks or parsing", async () => {
    const root = await tempRoot();
    const archivePath = path.join(root, "oversized-source.zip");
    const handle = await fsPromises.open(archivePath, "w");
    await handle.truncate(MAX_COMPRESSED_PORTABLE_ARCHIVE_SIZE + 1);
    await handle.close();
    const targetHome = path.join(root, "target");
    const target = path.join(targetHome, ".quotabar-win");

    await expect(preflightPortableZip(archivePath)).rejects.toThrow("Invalid portable archive source");
    await expect(stagePortableImport(archivePath, target, targetHome)).rejects.toThrow("Portable data import failed");
    await expect(access(targetHome)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("restores byte-exact originals for every managed apply rename failure position", async () => {
    for (let failurePosition = 1; failurePosition <= 6; failurePosition += 1) {
      const root = await tempRoot();
      const source = path.join(root, "source", ".quotabar-win");
      const targetHome = path.join(root, `target-${failurePosition}`);
      const target = path.join(targetHome, ".quotabar-win");
      const archivePath = path.join(root, `${failurePosition}.zip`);
      const originalSettings = "{\"costWindow\":\"30d\"}\n";
      const originalIngest = "{\"schemaVersion\":1,\"sources\":{\"original\":{\"size\":1,\"processedAt\":\"2026-01-01T00:00:00.000Z\"}}}\n";
      await put(source, "settings.json", "{\"costWindow\":\"7d\"}");
      await put(source, "usage/events/2026-08.jsonl", portableEventLine(`new-${failurePosition}`, "2026-08-01T00:00:00.000Z"));
      await put(target, "settings.json", originalSettings);
      const oldData = portableEventLine(`old-${failurePosition}`, "2026-06-01T00:00:00.000Z");
      await put(target, "usage/events/2026-06.jsonl", oldData);
      await put(target, "usage/ingest-state.json", originalIngest);
      await put(target, "quotabar.log", "keep-log");
      await put(target, "cache/prices.json", "keep-cache");
      await put(target, "debug/events.jsonl", "keep-debug");
      await exportPortableData(source, archivePath);
      await stagePortableImport(archivePath, target, targetHome);
      let position = 0;
      let injected = false;
      const rename: typeof fsPromises.rename = async (from, to) => {
        const managed = String(to).includes(".rollback") || String(from).includes("portable-import-");
        if (managed) position += 1;
        if (!injected && managed && position === failurePosition) {
          injected = true;
          throw new Error("injected apply rename failure");
        }
        return fsPromises.rename(from, to);
      };

      await expect(applyPendingImport(target, { rename })).rejects.toThrow("Portable data apply failed");
      expect(injected, `rename ${failurePosition}`).toBe(true);
      expect(await readFile(path.join(target, "settings.json"), "utf8")).toBe(originalSettings);
      expect(await readFile(path.join(target, "usage/events/2026-06.jsonl"), "utf8")).toBe(oldData);
      expect(await readFile(path.join(target, "usage/ingest-state.json"), "utf8")).toBe(originalIngest);
      await expect(access(path.join(target, "usage/events/2026-08.jsonl"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(path.join(target, "quotabar.log"), "utf8")).toBe("keep-log");
      expect(await readFile(path.join(target, "cache/prices.json"), "utf8")).toBe("keep-cache");
      expect(await readFile(path.join(target, "debug/events.jsonl"), "utf8")).toBe("keep-debug");
    }
  });

  it("retains pending recovery data and the sole original copy when rollback restoration fails", async () => {
    const root = await tempRoot();
    const source = path.join(root, "source", ".quotabar-win");
    const targetHome = path.join(root, "target-rollback-failure");
    const target = path.join(targetHome, ".quotabar-win");
    const archivePath = path.join(root, "rollback-failure.zip");
    await put(source, "settings.json", "{\"costWindow\":\"7d\"}");
    await put(source, "usage/events/2026-08.jsonl", portableEventLine("rollback-new", "2026-08-01T00:00:00.000Z"));
    await put(target, "settings.json", "original-settings\n");
    await put(target, "usage/events/2026-06.jsonl", portableEventLine("rollback-old", "2026-06-01T00:00:00.000Z"));
    await exportPortableData(source, archivePath);
    await stagePortableImport(archivePath, target, targetHome);
    const pendingPath = path.join(target, ".portable-import.pending.json");
    const pending = JSON.parse(await readFile(pendingPath, "utf8"));
    const rollbackDir = path.join(targetHome, pending.rollbackDirectory);
    const stagingDir = path.join(targetHome, pending.stagingDirectory);
    let managedPosition = 0;
    const rename: typeof fsPromises.rename = async (from, to) => {
      const managed = String(to).includes(".rollback") || String(from).includes("portable-import-");
      if (managed) managedPosition += 1;
      if (managedPosition === 4) throw new Error("primary failure");
      if (String(from).startsWith(rollbackDir) && String(from).endsWith("settings.json")) {
        throw new Error("rollback restoration failure");
      }
      return fsPromises.rename(from, to);
    };

    await expect(applyPendingImport(target, { rename })).rejects.toMatchObject({
      message: "Portable data apply failed",
      rollbackOutcome: "pending-recovery",
    });
    await expect(access(pendingPath)).resolves.toBeUndefined();
    await expect(access(stagingDir)).resolves.toBeUndefined();
    expect(await readFile(path.join(rollbackDir, "settings.json"), "utf8")).toBe("original-settings\n");
  });

  it("rolls back post-apply corruption and does not loop on the next startup", async () => {
    const root = await tempRoot();
    const source = path.join(root, "source", ".quotabar-win");
    const targetHome = path.join(root, "target-post-verify");
    const target = path.join(targetHome, ".quotabar-win");
    const archivePath = path.join(root, "post-verify.zip");
    await put(source, "settings.json", "{\"costWindow\":\"7d\"}\n");
    await put(source, "usage/events/2026-08.jsonl", portableEventLine("post-new", "2026-08-01T00:00:00.000Z"));
    await put(target, "settings.json", "{\"costWindow\":\"30d\"}\n");
    const oldData = portableEventLine("post-old", "2026-06-01T00:00:00.000Z");
    await put(target, "usage/events/2026-06.jsonl", oldData);
    await exportPortableData(source, archivePath);
    await stagePortableImport(archivePath, target, targetHome);
    let importedRenames = 0;
    const rename: typeof fsPromises.rename = async (from, to) => {
      await fsPromises.rename(from, to);
      if (String(from).includes("portable-import-") && !String(from).includes("rollback")) {
        importedRenames += 1;
        if (importedRenames === 3) await writeFile(path.join(target, "settings.json"), "corrupt-after-apply\n");
      }
    };

    await expect(applyPendingImport(target, { rename })).rejects.toMatchObject({
      message: "Portable data apply failed",
      rollbackOutcome: "completed",
    });
    expect(await readFile(path.join(target, "settings.json"), "utf8")).toBe("{\"costWindow\":\"30d\"}\n");
    expect(await readFile(path.join(target, "usage/events/2026-06.jsonl"), "utf8")).toBe(oldData);
    await expect(applyPendingImport(target)).resolves.toEqual({ applied: false, fileCount: 0, totalBytes: 0 });
  });

  it.each(["rollback", "staging", "pending"] as const)(
    "resumes aborted import cleanup after a crash at the %s boundary",
    async (crashAt) => {
      const root = await tempRoot();
      const source = path.join(root, "source", ".quotabar-win");
      const targetHome = path.join(root, `target-aborted-${crashAt}`);
      const target = path.join(targetHome, ".quotabar-win");
      const archivePath = path.join(root, `aborted-${crashAt}.zip`);
      const originalSettings = "{\"costWindow\":\"30d\"}\n";
      await put(source, "settings.json", "{\"costWindow\":\"7d\"}\n");
      await put(source, "usage/events/2026-08.jsonl", portableEventLine(`aborted-new-${crashAt}`, "2026-08-01T00:00:00.000Z"));
      await put(target, "settings.json", originalSettings);
      const oldData = portableEventLine(`aborted-old-${crashAt}`, "2026-06-01T00:00:00.000Z");
      await put(target, "usage/events/2026-06.jsonl", oldData);
      await exportPortableData(source, archivePath);
      await stagePortableImport(archivePath, target, targetHome);
      const pending = JSON.parse(await readFile(path.join(target, ".portable-import.pending.json"), "utf8"));
      const stagingDir = path.join(targetHome, pending.stagingDirectory);
      let importedRenames = 0;
      const rename: typeof fsPromises.rename = async (from, to) => {
        await fsPromises.rename(from, to);
        if (String(from).startsWith(`${stagingDir}${path.sep}`)) {
          importedRenames += 1;
          if (importedRenames === 3) await writeFile(path.join(target, "settings.json"), "corrupt-after-apply\n");
        }
      };
      let cleanupCalls = 0;
      const removeTree = async (directory: string) => {
        cleanupCalls += 1;
        await fsPromises.rm(directory, { recursive: true });
        if ((crashAt === "rollback" && cleanupCalls === 1) || (crashAt === "staging" && cleanupCalls === 2)) {
          throw new Error(`crash after ${crashAt} cleanup`);
        }
      };
      const unlinkPending = async (filePath: string) => {
        await fsPromises.unlink(filePath);
        if (crashAt === "pending") throw new Error("crash after pending cleanup");
      };

      const applying = expect(applyPendingImport(target, { rename, removeTree, unlinkPending }));
      if (crashAt === "pending") {
        await applying.rejects.toMatchObject({ rollbackOutcome: "completed" });
      } else {
        await applying.rejects.toMatchObject({ rollbackOutcome: "pending-recovery" });
      }
      expect(await readFile(path.join(target, "settings.json"), "utf8")).toBe(originalSettings);
      expect(await readFile(path.join(target, "usage/events/2026-06.jsonl"), "utf8")).toBe(oldData);

      await expect(applyPendingImport(target)).resolves.toEqual({ applied: false, fileCount: 0, totalBytes: 0 });
      await expect(access(path.join(target, ".portable-import.pending.json"))).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("resumes when the aborted phase write fails after rollback completed", async () => {
    const root = await tempRoot();
    const source = path.join(root, "source", ".quotabar-win");
    const targetHome = path.join(root, "target-aborted-phase-write");
    const target = path.join(targetHome, ".quotabar-win");
    const archivePath = path.join(root, "aborted-phase-write.zip");
    const originalSettings = "{\"costWindow\":\"30d\"}\n";
    await put(source, "settings.json", "{\"costWindow\":\"7d\"}\n");
    await put(source, "usage/events/2026-08.jsonl", portableEventLine("phase-new", "2026-08-01T00:00:00.000Z"));
    await put(target, "settings.json", originalSettings);
    await put(target, "usage/events/2026-06.jsonl", portableEventLine("phase-old", "2026-06-01T00:00:00.000Z"));
    await exportPortableData(source, archivePath);
    await stagePortableImport(archivePath, target, targetHome);
    const pendingPath = path.join(target, ".portable-import.pending.json");
    const pending = JSON.parse(await readFile(pendingPath, "utf8"));
    const stagingDir = path.join(targetHome, pending.stagingDirectory);
    let importedRenames = 0;
    const rename: typeof fsPromises.rename = async (from, to) => {
      await fsPromises.rename(from, to);
      if (String(from).startsWith(`${stagingDir}${path.sep}`)) {
        importedRenames += 1;
        if (importedRenames === 3) await writeFile(path.join(target, "settings.json"), "corrupt-after-apply\n");
      }
    };
    let completedPhaseRenames = 0;
    let injected = false;
    const pendingWriteCheckpoint = async (checkpoint: import("../src/portable/archiveService").PendingWriteCheckpoint) => {
      if (checkpoint === "after-rename") completedPhaseRenames += 1;
      if (checkpoint === "before-temp-write" && completedPhaseRenames === 2) {
        injected = true;
        throw new Error("crash before aborted phase write");
      }
    };

    await expect(applyPendingImport(target, { rename, pendingWriteCheckpoint })).rejects.toMatchObject({
      rollbackOutcome: "pending-recovery",
    });
    expect(injected).toBe(true);
    expect(JSON.parse(await readFile(pendingPath, "utf8"))).toMatchObject({ phase: "rolling-back" });
    expect(await readFile(path.join(target, "settings.json"), "utf8")).toBe(originalSettings);

    await expect(applyPendingImport(target)).resolves.toEqual({ applied: false, fileCount: 0, totalBytes: 0 });
    await expect(access(pendingPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("remembers a corrupted brand-new file while resuming rolling-back cleanup", async () => {
    const root = await tempRoot();
    const source = path.join(root, "source", ".quotabar-win");
    const targetHome = path.join(root, "target-new-file-rollback");
    const target = path.join(targetHome, ".quotabar-win");
    const archivePath = path.join(root, "new-file-rollback.zip");
    const originalSettings = "{\"costWindow\":\"30d\"}\n";
    await put(source, "settings.json", "{\"costWindow\":\"7d\"}\n");
    await put(source, "usage/events/2026-08.jsonl", portableEventLine("brand-new", "2026-08-01T00:00:00.000Z"));
    await put(target, "settings.json", originalSettings);
    await exportPortableData(source, archivePath);
    await stagePortableImport(archivePath, target, targetHome);
    const pendingPath = path.join(target, ".portable-import.pending.json");
    const rename: typeof fsPromises.rename = async (from, to) => {
      await fsPromises.rename(from, to);
      if (String(to).endsWith(path.join("usage", "events", "2026-08.jsonl"))) {
        await writeFile(path.join(target, "usage/events/2026-08.jsonl"), "corrupt-new-file\n");
      }
    };
    let completedPhaseRenames = 0;
    const pendingWriteCheckpoint = async (checkpoint: import("../src/portable/archiveService").PendingWriteCheckpoint) => {
      if (checkpoint === "after-rename") completedPhaseRenames += 1;
      if (checkpoint === "before-temp-write" && completedPhaseRenames === 2) {
        throw new Error("crash before aborted phase write");
      }
    };

    await expect(applyPendingImport(target, { rename, pendingWriteCheckpoint })).rejects.toMatchObject({
      rollbackOutcome: "pending-recovery",
    });
    expect(JSON.parse(await readFile(pendingPath, "utf8"))).toMatchObject({ phase: "rolling-back" });
    expect(await readFile(path.join(target, "settings.json"), "utf8")).toBe(originalSettings);
    await expect(access(path.join(target, "usage/events/2026-08.jsonl"))).rejects.toMatchObject({ code: "ENOENT" });

    await expect(applyPendingImport(target)).resolves.toEqual({ applied: false, fileCount: 0, totalBytes: 0 });
    await expect(access(pendingPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(path.join(target, "usage/events/2026-08.jsonl"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  // This real backup round trip took 44s on Windows. Keep the larger budgets
  // local to the stress cases so ordinary tests still fail fast.
  it("stages, verifies, and applies with a private backup file larger than 64 MiB", { timeout: 120_000 }, async () => {
    const root = await tempRoot();
    const source = path.join(root, "source", ".quotabar-win");
    const targetHome = path.join(root, "target-large-backup");
    const target = path.join(targetHome, ".quotabar-win");
    const archivePath = path.join(root, "large-backup.zip");
    const largeLogPath = path.join(target, "debug", "large.log");
    const largeSize = MAX_ARCHIVE_FILE_SIZE + 1;
    await put(source, "settings.json", "{\"costWindow\":\"7d\"}");
    await put(target, "settings.json", "{\"costWindow\":\"30d\"}");
    await mkdir(path.dirname(largeLogPath), { recursive: true });
    await writeFile(largeLogPath, Buffer.alloc(largeSize, 0x61));
    await exportPortableData(source, archivePath);

    const staged = await stagePortableImport(archivePath, target, targetHome);
    expect(staged.backupPath).toContain("QuotaBar Backups");
    await expect(applyPendingImport(target)).resolves.toMatchObject({ applied: true });
    expect((await fsPromises.stat(largeLogPath)).size).toBe(largeSize);
  });

  it("resumes committed cleanup after crashes at every cleanup boundary", async () => {
    for (const crashAt of ["rollback", "staging", "pending"] as const) {
      const root = await tempRoot();
      const source = path.join(root, "source", ".quotabar-win");
      const targetHome = path.join(root, `target-cleanup-${crashAt}`);
      const target = path.join(targetHome, ".quotabar-win");
      const archivePath = path.join(root, `${crashAt}.zip`);
      await put(source, "settings.json", "{\"costWindow\":\"7d\"}");
      await put(target, "settings.json", "{\"costWindow\":\"30d\"}");
      await exportPortableData(source, archivePath);
      await stagePortableImport(archivePath, target, targetHome);
      let cleanupCalls = 0;
      let unlinkCalls = 0;
      const removeTree = async (directory: string) => {
        cleanupCalls += 1;
        await fsPromises.rm(directory, { recursive: true });
        if ((crashAt === "rollback" && cleanupCalls === 1) || (crashAt === "staging" && cleanupCalls === 2)) {
          throw new Error("simulated cleanup crash");
        }
      };
      const unlinkPending = async (filePath: string) => {
        unlinkCalls += 1;
        await fsPromises.unlink(filePath);
        if (crashAt === "pending") throw new Error("simulated pending unlink crash");
      };

      const applying = expect(applyPendingImport(target, { removeTree, unlinkPending }));
      if (crashAt === "pending") await applying.resolves.toMatchObject({ applied: true });
      else {
        await applying.rejects.toMatchObject({
          message: "Portable data apply failed",
          rollbackOutcome: "pending-recovery",
        });
      }
      expect(cleanupCalls).toBeGreaterThan(0);
      if (crashAt === "pending") expect(unlinkCalls).toBe(1);
      await expect(applyPendingImport(target)).resolves.toMatchObject({ applied: crashAt !== "pending" });
      expect(JSON.parse(await readFile(path.join(target, "settings.json"), "utf8")).costWindow).toBe("7d");
    }
  });

  it("treats an unlink that succeeded before throwing as completed apply cleanup", async () => {
    const root = await tempRoot();
    const source = path.join(root, "source", ".quotabar-win");
    const targetHome = path.join(root, "target-unlink-after-success");
    const target = path.join(targetHome, ".quotabar-win");
    const archivePath = path.join(root, "unlink-after-success.zip");
    await put(source, "settings.json", "{\"costWindow\":\"7d\"}\n");
    await put(target, "settings.json", "{\"costWindow\":\"30d\"}\n");
    await exportPortableData(source, archivePath);
    await stagePortableImport(archivePath, target, targetHome);
    const unlinkPending = async (filePath: string) => {
      await fsPromises.unlink(filePath);
      throw new Error("throw after durable unlink");
    };

    await expect(applyPendingImport(target, { unlinkPending })).resolves.toMatchObject({ applied: true });
    expect(JSON.parse(await readFile(path.join(target, "settings.json"), "utf8"))).toMatchObject({ costWindow: "7d" });
    await expect(applyPendingImport(target)).resolves.toEqual({ applied: false, fileCount: 0, totalBytes: 0 });
  });

  it("streams portable payloads sequentially with bounded chunks", async () => {
    const root = await tempRoot();
    const source = path.join(root, "source", ".quotabar-win");
    const targetHome = path.join(root, "target-stream-observer");
    const target = path.join(targetHome, ".quotabar-win");
    const archivePath = path.join(root, "streamed.zip");
    await put(source, "usage/events/2026-07.jsonl", portableEventLine("stream", "2026-07-01T00:00:00.000Z")
      .replace("claude-sonnet-4", `claude-${"x".repeat(2 * 1024 * 1024)}`));
    await put(source, "quota/snapshots/2026-08.jsonl", portableQuotaLine("codex-stream", "2026-08-01T00:00:00.000Z", "x".repeat(2 * 1024 * 1024)));
    await put(target, "settings.json", "{}");
    await exportPortableData(source, archivePath);
    const entryOrder: string[] = [];
    let maximumChunk = 0;
    let activeValidationPayloads = 0;
    let maximumActiveValidationPayloads = 0;
    const validationOrder: string[] = [];

    await stagePortableImport(archivePath, target, targetHome, {
      onStreamChunk: (entryPath, bytes) => {
        if (entryOrder.at(-1) !== entryPath) entryOrder.push(entryPath);
        maximumChunk = Math.max(maximumChunk, bytes);
      },
      onContentValidation: (entryPath, phase) => {
        validationOrder.push(`${phase}:${entryPath}`);
        activeValidationPayloads += phase === "start" ? 1 : -1;
        maximumActiveValidationPayloads = Math.max(maximumActiveValidationPayloads, activeValidationPayloads);
      },
    });

    expect(new Set(entryOrder)).toEqual(new Set(["quota/snapshots/2026-08.jsonl", "usage/events/2026-07.jsonl"]));
    expect(entryOrder).toHaveLength(2);
    expect(maximumChunk).toBeGreaterThan(0);
    expect(maximumChunk).toBeLessThan(2 * 1024 * 1024);
    expect(maximumActiveValidationPayloads).toBe(1);
    expect(activeValidationPayloads).toBe(0);
    expect(validationOrder).toEqual([
      "start:quota/snapshots/2026-08.jsonl",
      "end:quota/snapshots/2026-08.jsonl",
      "start:usage/events/2026-07.jsonl",
      "end:usage/events/2026-07.jsonl",
    ]);
  });

  it("rolls back when a staged file is swapped during its rename", async () => {
    const root = await tempRoot();
    const source = path.join(root, "source", ".quotabar-win");
    const targetHome = path.join(root, "target-staged-swap");
    const target = path.join(targetHome, ".quotabar-win");
    const archivePath = path.join(root, "staged-swap.zip");
    const original = "{\"costWindow\":\"30d\"}\n";
    await put(source, "settings.json", "{\"costWindow\":\"7d\"}");
    await put(target, "settings.json", original);
    await exportPortableData(source, archivePath);
    await stagePortableImport(archivePath, target, targetHome);
    let swapped = false;
    const rename: typeof fsPromises.rename = async (from, to) => {
      if (!swapped && String(from).includes("portable-import-") && String(from).endsWith("settings.json")) {
        swapped = true;
        await writeFile(from, "swapped-after-validation", "utf8");
      }
      return fsPromises.rename(from, to);
    };

    await expect(applyPendingImport(target, { rename })).rejects.toThrow("Portable data apply failed");
    expect(swapped).toBe(true);
    expect(await readFile(path.join(target, "settings.json"), "utf8")).toBe(original);
  });

  it("refuses a rollback-directory junction swap before recursive cleanup", async () => {
    const root = await tempRoot();
    const source = path.join(root, "source", ".quotabar-win");
    const targetHome = path.join(root, "target-cleanup-junction");
    const target = path.join(targetHome, ".quotabar-win");
    const archivePath = path.join(root, "cleanup-junction.zip");
    const external = path.join(root, "external-do-not-delete");
    await put(source, "settings.json", "{\"costWindow\":\"7d\"}");
    await put(target, "settings.json", "{\"costWindow\":\"30d\"}");
    await put(external, "marker.txt", "keep-me");
    await exportPortableData(source, archivePath);
    await stagePortableImport(archivePath, target, targetHome);
    const pendingPath = path.join(target, ".portable-import.pending.json");
    const pending = JSON.parse(await readFile(pendingPath, "utf8"));
    const rollbackDir = path.join(targetHome, pending.rollbackDirectory);
    let swapped = false;
    const rename: typeof fsPromises.rename = async (from, to) => {
      await fsPromises.rename(from, to);
      if (!swapped && String(from).includes("portable-import-") && String(from).endsWith(path.join("usage", "ingest-state.json"))) {
        swapped = true;
        await rm(rollbackDir, { recursive: true });
        await symlink(external, rollbackDir, "junction");
      }
    };

    await expect(applyPendingImport(target, { rename })).rejects.toThrow("Portable data apply failed");
    expect(swapped).toBe(true);
    expect(await readFile(path.join(external, "marker.txt"), "utf8")).toBe("keep-me");
    await expect(access(pendingPath)).resolves.toBeUndefined();
  });

  it("stops central-directory collection at entry 25,001 without retaining the overflow entry", { timeout: 90_000 }, async () => {
    const root = await tempRoot();
    const archivePath = path.join(root, "too-many.zip");
    await writeSyntheticZip(archivePath, (zip) => {
      for (let index = 0; index <= MAX_ARCHIVE_ENTRIES; index += 1) {
        zip.addBuffer(Buffer.alloc(0), `quota/${index}.jsonl`, { compress: false });
      }
    });
    let observed = 0;
    let maximumRetained = 0;

    await expect(preflightPortableZip(archivePath, {
      onCentralDirectoryEntry: (seen, retained) => {
        observed = seen;
        maximumRetained = Math.max(maximumRetained, retained);
      },
    })).rejects.toThrow("Archive contains too many entries");
    expect(observed).toBe(MAX_ARCHIVE_ENTRIES + 1);
    expect(maximumRetained).toBe(MAX_ARCHIVE_ENTRIES);
  });

  it("rejects excessive cumulative central-directory metadata before reading payloads", async () => {
    const root = await tempRoot();
    const archivePath = path.join(root, "metadata-bomb.zip");
    const comment = "x".repeat(60_000);
    await writeSyntheticZip(archivePath, (zip) => {
      for (let index = 0; index < 300; index += 1) {
        zip.addBuffer(Buffer.alloc(0), `quota/${index}.jsonl`, { compress: false, fileComment: comment } as Partial<import("yazl").FileOptions>);
      }
    });
    let payloadChunks = 0;

    await expect(preflightPortableZip(archivePath, {
      onStreamChunk: () => { payloadChunks += 1; },
    })).rejects.toThrow("Archive central directory metadata exceeds the limit");
    expect(payloadChunks).toBe(0);
  });

  it("uses one portable cap that permits a valid incompressible archive above 256 MiB", async () => {
    expect(MAX_COMPRESSED_PORTABLE_ARCHIVE_SIZE).toBeGreaterThan(256 * 1024 * 1024);
  });

  it("exports and imports a practical incompressible portable archive above 256 MiB", { timeout: 240_000 }, async () => {
    const root = await tempRoot();
    const source = path.join(root, "large-incompressible-source", ".quotabar-win");
    const targetHome = path.join(root, "large-incompressible-target");
    const target = path.join(targetHome, ".quotabar-win");
    const archivePath = path.join(root, "large-incompressible.zip");
    for (let index = 0; index < 6; index += 1) {
      const month = String(index + 1).padStart(2, "0");
      const padding = randomBytes(47 * 1024 * 1024).toString("base64");
      await put(source, `quota/snapshots/2026-${month}.jsonl`, portableQuotaLine(
        `large-${index}`,
        `2026-${month}-01T00:00:00.000Z`,
        padding,
      ));
    }
    await put(target, "settings.json", "{}");

    await exportPortableData(source, archivePath);
    expect((await fsPromises.stat(archivePath)).size).toBeGreaterThan(256 * 1024 * 1024);
    await expect(stagePortableImport(archivePath, target, targetHome)).resolves.toMatchObject({ pending: true, fileCount: 6 });
  });

  it("removes a partial export when the streaming output cap is exceeded", async () => {
    const root = await tempRoot();
    const appDir = path.join(root, ".quotabar-win");
    const archivePath = path.join(root, "capped.zip");
    await mkdir(path.join(appDir, "quota"), { recursive: true });
    await writeFile(path.join(appDir, "quota/data.jsonl"), randomBytes(2 * 1024 * 1024));

    await expect(exportPortableData(appDir, archivePath, { maximumArchiveBytes: 1024 }))
      .rejects.toThrow("Portable data export failed");
    await expect(access(archivePath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(`${archivePath}.partial`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps pending metadata parseable across every atomic phase-write crash boundary", async () => {
    for (const crashAt of ["before-temp-write", "after-temp-write", "after-temp-fsync", "after-rename"] as const) {
      const root = await tempRoot();
      const source = path.join(root, `source-${crashAt}`, ".quotabar-win");
      const targetHome = path.join(root, `target-${crashAt}`);
      const target = path.join(targetHome, ".quotabar-win");
      const archivePath = path.join(root, `${crashAt}.zip`);
      await put(source, "settings.json", "{\"costWindow\":\"7d\"}");
      await put(target, "settings.json", "{\"costWindow\":\"30d\"}");
      await exportPortableData(source, archivePath);
      await stagePortableImport(archivePath, target, targetHome);
      const pendingPath = path.join(target, ".portable-import.pending.json");
      let crashed = false;

      await expect(applyPendingImport(target, {
        pendingWriteCheckpoint: async (checkpoint) => {
          if (!crashed && checkpoint === crashAt) {
            crashed = true;
            throw new Error("simulated pending phase crash");
          }
        },
      })).rejects.toThrow("Portable data apply failed");
      expect(crashed).toBe(true);
      const pendingText = await readFile(pendingPath, "utf8");
      expect(() => JSON.parse(pendingText)).not.toThrow();
      await expect(applyPendingImport(target)).resolves.toMatchObject({ applied: true });
      expect((await fsPromises.readdir(target)).filter((name) => name.includes("pending.json.") && name.endsWith(".tmp")))
        .toEqual([]);
    }
  });

  it("rejects a full backup whose source changes A-to-B-to-A around the streaming writer", async () => {
    const root = await tempRoot();
    const appDir = path.join(root, ".quotabar-win");
    const backupPath = path.join(root, "QuotaBar Backups", "swap.zip");
    const settingsPath = path.join(appDir, "settings.json");
    await put(appDir, "settings.json", "original-A");

    await expect(createFullBackup(appDir, backupPath, {
      afterSnapshot: async () => { await writeFile(settingsPath, "replacement-B"); },
      beforeVerification: async () => { await writeFile(settingsPath, "original-A"); },
    })).rejects.toThrow("QuotaBar backup failed");
    await expect(access(backupPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(`${backupPath}.partial`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("writes and verifies private ZIP64 backups while portable ZIP64 remains forbidden", async () => {
    const root = await tempRoot();
    const appDir = path.join(root, ".quotabar-win");
    const backupPath = path.join(root, "QuotaBar Backups", "zip64.zip");
    await put(appDir, "settings.json", "small-private-backup");

    await expect(createFullBackup(appDir, backupPath, { forceZip64Format: true }))
      .resolves.toMatchObject({ path: backupPath, fileCount: 1 });
    const bytes = await readFile(backupPath);
    expect(bytes.includes(Buffer.from([0x50, 0x4b, 0x06, 0x06]))).toBe(true);
  });

  it("restores root settings when the rollback parent is replaced by a junction at the rename boundary", async () => {
    const root = await tempRoot();
    const source = path.join(root, "source-parent-swap", ".quotabar-win");
    const targetHome = path.join(root, "target-parent-swap");
    const target = path.join(targetHome, ".quotabar-win");
    const archivePath = path.join(root, "parent-swap.zip");
    const external = path.join(root, "external-parent-swap");
    const original = "{\"costWindow\":\"30d\"}\n";
    await put(source, "settings.json", "{\"costWindow\":\"7d\"}");
    await put(target, "settings.json", original);
    await put(external, "marker.txt", "external-must-survive");
    await exportPortableData(source, archivePath);
    await stagePortableImport(archivePath, target, targetHome);
    const pending = JSON.parse(await readFile(path.join(target, ".portable-import.pending.json"), "utf8"));
    const rollbackDir = path.join(targetHome, pending.rollbackDirectory);
    const displaced = `${rollbackDir}.displaced`;
    let swapped = false;
    const rename: typeof fsPromises.rename = async (from, to) => {
      await fsPromises.rename(from, to);
      if (!swapped && from === path.join(target, "settings.json")) {
        swapped = true;
        await fsPromises.rename(rollbackDir, displaced);
        await symlink(external, rollbackDir, "junction");
      }
    };

    await expect(applyPendingImport(target, { rename })).rejects.toThrow("Portable data apply failed");
    expect(swapped).toBe(true);
    expect(await readFile(path.join(target, "settings.json"), "utf8")).toBe(original);
    expect(await readFile(path.join(external, "marker.txt"), "utf8")).toBe("external-must-survive");
    expect(await readFile(path.join(displaced, "settings.json"), "utf8")).toBe(original);
  });

  it("does not pass the portable archive cap to the private backup writer", async () => {
    const root = await tempRoot();
    const appDir = path.join(root, ".quotabar-win");
    const backupPath = path.join(root, "QuotaBar Backups", "uncapped-private.zip");
    await put(appDir, "settings.json", "private-backup");
    const policies: Array<{ maximumArchiveBytes?: number; forceZip64Format: boolean }> = [];

    await createFullBackup(appDir, backupPath, {
      onWriterPolicy: (policy) => { policies.push(policy); },
    });

    expect(policies).toEqual([{ maximumArchiveBytes: undefined, forceZip64Format: false }]);
  });

  it("selects ZIP64 for a synthetic private snapshot above four GiB without allocating it", () => {
    expect(privateBackupWriterPolicy([{ size: 0x1_0000_0000 }])).toEqual({
      maximumArchiveBytes: undefined,
      forceZip64Format: true,
    });
  });
});
