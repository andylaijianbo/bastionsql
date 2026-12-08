import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import i18n from "../i18n";

const srcRoot = join(process.cwd(), "src");
const apiClient = join(srcRoot, "api", "client.ts");
const queryKeysFile = join(srcRoot, "api", "queryKeys.ts");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? sourceFiles(path) : [path];
  });
}

function productionFiles(): string[] {
  return sourceFiles(srcRoot).filter((file) => {
    const rel = relative(srcRoot, file).replaceAll("\\", "/");
    return (
      !rel.startsWith("test/") &&
      /\.(ts|tsx)$/.test(rel) &&
      file !== apiClient &&
      file !== queryKeysFile
    );
  });
}

describe("frontend architecture constraints", () => {
  it("routes unknown error normalization through errorMessage", () => {
    const duplicate = "err instanceof Error ? err.message : String(err)";
    const offenders = productionFiles()
      .filter((file) => readFileSync(file, "utf8").includes(duplicate))
      .map((file) => relative(srcRoot, file).replaceAll("\\", "/"));

    expect(offenders).toEqual([]);
  });

  it("declares query cache keys only in api/queryKeys", () => {
    const literalKey = /queryKey: \[|setQueryData\(\[/;
    const offenders = productionFiles()
      .filter((file) => literalKey.test(readFileSync(file, "utf8")))
      .map((file) => relative(srcRoot, file).replaceAll("\\", "/"));

    expect(offenders).toEqual([]);
  });

  it("keeps en and zh translation keys in sync", () => {
    const en = translationKeys(i18n.getResourceBundle("en", "translation"));
    const zh = translationKeys(i18n.getResourceBundle("zh", "translation"));

    expect(zh.filter((key) => !en.includes(key))).toEqual([]);
    expect(en.filter((key) => !zh.includes(key))).toEqual([]);
  });
});

function translationKeys(bundle: unknown, prefix = ""): string[] {
  if (bundle === null || typeof bundle !== "object") return [];
  return Object.entries(bundle as Record<string, unknown>).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return typeof value === "string" ? [path] : translationKeys(value, path);
  });
}
