import { readdirSync, readFileSync, statSync } from "node:fs";
import ts from "typescript";
import { dirname, join, relative } from "node:path";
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
    expect(offenders(/(\w+) instanceof Error \? \1\.message : String\(\1\)/)).toEqual([]);
  });

  it("fetches shared queries through api/queries", () => {
    // These keys must always be filled by the same request.
    const shared = /queryKey:\s*queryKeys\.(systemInfo|apis|publishedAPIs|candidates|accessRequests|pendingAccessRequests|datasources|components)\b[^}]*queryFn/;
    const queriesFile = join(srcRoot, "api", "queries.ts");
    expect(offenders(shared).filter((file) => join(srcRoot, file) !== queriesFile)).toEqual([]);
  });

  it("declares query cache keys only in api/queryKeys", () => {
    expect(offenders(/queryKey:\s*\[|[gs]etQueryData\(\s*\[/)).toEqual([]);
  });

  it("parses comma-separated form values with splitCSV", () => {
    // BindingsPanel keeps raw items while typing and trims on blur.
    const allowed = new Set(["text.ts", "components/consumers/BindingsPanel.tsx"]);
    expect(offenders(/\.split\(\s*","\s*\)/).filter((file) => !allowed.has(file))).toEqual([]);
  });

  it("uses design-system classes instead of copying them", () => {
    // Card elevation is the shadow-[var(--shadow-card)] class; field labels use fieldLabelCls.
    const copies = /boxShadow:\s*"var\(--shadow-card\)"|"mb-1 block text-xs font-medium text-\[var\(--text-secondary\)\]"/;
    const uiFile = join(srcRoot, "components", "ui.tsx");
    expect(offenders(copies).filter((file) => join(srcRoot, file) !== uiFile)).toEqual([]);
  });

  it("writes notice text through i18n", () => {
    // `{ kind, text: "Saved ..." }` skips translation; use t("notices.…").
    expect(offenders(/\btext:\s*(["'`])[A-Za-z]/)).toEqual([]);
  });

  it("leaves CopyButton's default labels to the component", () => {
    // CopyButton translates common.copy / common.copied itself; pass label props only for different text.
    const redundant = /\b(?:label|copiedLabel)=\{t\("common\.(?:copy|copied)"\)\}/;
    const offendersByTag = productionFiles().flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(/<CopyButton\b[\s\S]*?\/>/g)]
        .filter(([tag]) => redundant.test(tag))
        .map(() => relative(srcRoot, file).replaceAll("\\", "/")),
    );
    expect(offendersByTag).toEqual([]);
  });

  it("types action notices with the shared Notice type", () => {
    const uiFile = join(srcRoot, "components", "ui.tsx");
    expect(offenders(/kind:\s*"ok"\s*\|\s*"err"\s*;/).filter((file) => join(srcRoot, file) !== uiFile)).toEqual([]);
  });

  it("formats dates only through i18n/format", () => {
    const owner = join(srcRoot, "i18n", "format.ts");
    expect(offenders(/\.toLocale(String|DateString|TimeString)\(/).filter((file) => join(srcRoot, file) !== owner)).toEqual([]);
  });

  it("keeps the api leaf modules free of api imports", () => {
    for (const leaf of ["queryKeys.ts", "trace.ts"]) {
      expect(readFileSync(join(srcRoot, "api", leaf), "utf8")).not.toMatch(/from "\.\//);
    }
  });

  it("keeps api/client.ts at the bottom of the api layer", () => {
    // Other api modules build on client.ts; it may only import leaf modules
    // that import nothing from the api layer, or a cycle forms.
    const leaves = new Set(["./queryKeys", "./trace"]);
    const local = [...readFileSync(apiClient, "utf8").matchAll(/from "(\.\/[\w-]+)"/g)].map((m) => m[1]);
    expect(local.filter((path) => !leaves.has(path))).toEqual([]);
  });

  it("lets components fetch only item-scoped details (ADR 0044)", () => {
    // Page-level data belongs to views. These components load details of the
    // single item they are given, keyed by props and only when shown.
    const itemScoped = new Set([
      "components/ColumnImpact.tsx",
      "components/GrantedFields.tsx",
      "components/catalog/CatalogRequestForm.tsx",
      "components/consumers/BindingsPanel.tsx",
      "components/consumers/SandboxMock.tsx",
      "components/governance/CandidateCard.tsx",
    ]);
    const fetching = offenders(/\buse(Query|Queries|Mutation|BindingPreview)\(/).filter((file) => file.startsWith("components/"));
    expect(fetching.filter((file) => !itemScoped.has(file))).toEqual([]);
  });

  it("keeps the production graph acyclic, including type and lazy imports", () => {
    const files = new Set(sourceFiles(srcRoot).filter((path) =>
      /\.tsx?$/.test(path) && !relative(srcRoot, path).replaceAll("\\", "/").startsWith("test/"),
    ));
    const done = new Set<string>();
    const stack: string[] = [];
    const label = (file: string) => relative(srcRoot, file).replaceAll("\\", "/");
    function visit(file: string) {
      if (done.has(file)) return;
      if (stack.includes(file)) throw new Error([...stack, file].map(label).join(" -> "));
      stack.push(file);
      const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
      function walk(node: ts.Node) {
        const spec = ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
          ? node.moduleSpecifier
          : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
            ? node.arguments[0] : undefined;
        if (spec && ts.isStringLiteral(spec) && spec.text.startsWith(".")) {
          const path = join(dirname(file), spec.text);
          const target = [path, path + ".ts", path + ".tsx", join(path, "index.ts"), join(path, "index.tsx")]
            .find((candidate) => files.has(candidate));
          if (target) {
            if (/^(components|hooks)\//.test(label(file)) && label(target).startsWith("views/")) {
              throw new Error(label(file) + " depends on view " + label(target));
            }
            visit(target);
          }
        }
        ts.forEachChild(node, walk);
      }
      walk(source);
      stack.pop();
      done.add(file);
    }
    files.forEach(visit);
  });

  it("derives release environments from api/client releaseEnvironments", () => {
    const envLiteral = /<option[^>]*>\s*(dev|test|prod)\s*<\/option>|<option value="(dev|test|prod)"|["'](dev|test)["']\s*\||\|\s*["'](dev|test)["']|===?\s*["'](dev|test)["']|\[\s*["']dev["']\s*,/;
    expect(offenders(envLiteral)).toEqual([]);
  });

  it("keeps no orphan template files under components/ui or lib", () => {
    const allProd = sourceFiles(srcRoot).filter((path) =>
      /\.tsx?$/.test(path) && !relative(srcRoot, path).replaceAll("\\", "/").startsWith("test/"),
    );
    const imported = new Set<string>();
    for (const file of allProd) {
      const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
      const walk = (node: ts.Node) => {
        if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
          const raw = node.moduleSpecifier.text;
          const base = raw.startsWith("@/")
            ? join(srcRoot, raw.slice(2))
            : raw.startsWith(".")
              ? join(dirname(file), raw)
              : "";
          if (base) {
            const target = [base, base + ".ts", base + ".tsx", join(base, "index.ts"), join(base, "index.tsx")]
              .find((candidate) => allProd.includes(candidate));
            if (target && target !== file) imported.add(target);
          }
        }
        ts.forEachChild(node, walk);
      };
      walk(source);
    }
    const orphans = allProd
      .filter((file) => {
        const rel = relative(srcRoot, file).replaceAll("\\", "/");
        return /^(components\/ui|lib)\//.test(rel) && !imported.has(file);
      })
      .map((file) => relative(srcRoot, file).replaceAll("\\", "/"));
    expect(orphans).toEqual([]);
  });

  it("derives selectable datasource dialects from api/client datasourceDialects", () => {
    expect(offenders(/<option[^>]*value="(?:starrocks|clickhouse|trino|sqlserver|oracle)"/)).toEqual([]);
    expect(offenders(/\["mysql",\s*"mariadb",\s*"starrocks"/)).toEqual([]);
  });

  it("keeps concatenated text out of template literals and + around t()", () => {
    // `${t("x")}: ${id}` and `": " + t("x")` glue fragments together; interpolate inside the key instead.
    expect(offenders(/\$\{[^`}]*\bt\(|["'`]\s*\+\s*t\(/)).toEqual([]);
  });

  it("passes an options object to t() calls whose key expects interpolation", () => {
    // A bare t("iam.tabUsers") renders the literal "{{count}}"; the key needs { count } instead.
    const interpolated = new Set(
      translationEntries(i18n.getResourceBundle("en", "translation"))
        .filter(([, value]) => value.includes("{{"))
        .map(([key]) => key),
    );
    const bareCall = /\bt\(\s*["']([^"']+)["']\s*\)/g;
    const bareInterpolatedCalls = productionFiles().flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(bareCall)]
        .filter((match) => interpolated.has(match[1]))
        .map((match) => `${relative(srcRoot, file).replaceAll("\\", "/")} ${match[1]}`),
    );
    expect(bareInterpolatedCalls).toEqual([]);
  });

  it("keeps en and zh translation keys in sync", () => {
    const en = translationKeys(i18n.getResourceBundle("en", "translation"));
    const zh = translationKeys(i18n.getResourceBundle("zh", "translation"));

    expect(zh.filter((key) => !en.includes(key))).toEqual([]);
    expect(en.filter((key) => !zh.includes(key))).toEqual([]);
  });

  it("renders interpolated copy instead of concatenated fragments", async () => {
    await i18n.changeLanguage("en");
    try {
      expect(i18n.t("notices.revoked", { id: "cred-9" })).toBe("Revoked: cred-9");
      expect(i18n.t("components.listTitle", { count: 0 })).toBe("Components (0)");
      expect(i18n.t("components.listTitle", { count: 2 })).toBe("Components (2)");
      expect(i18n.t("catalogExt.deprecatedBadgeSunset", { prefix: i18n.t("catalogExt.sunsetPrefix"), date: "2027-01-01" }))
        .toBe("Deprecated (Sunset: 2027-01-01)");
      expect(i18n.t("iam.tabUsers")).toBe("Users");
      expect(i18n.t("iam.usersListTitle", { count: 2 })).toBe("Users (2)");
      expect(i18n.t("studioExt.paramsPanelTitle")).toBe("Parameters");

      await i18n.changeLanguage("zh");
      expect(i18n.t("notices.revoked", { id: "cred-9" })).toBe("已吊销: cred-9");
      expect(i18n.t("workbench.maskedField", { mask: "email" })).toBe("脱敏 (email)");
      expect(i18n.t("studioExt.tabParams", { count: 1 })).toBe("参数 (1)");
      expect(i18n.t("iam.tabUsers")).toBe("用户");
      expect(i18n.t("iam.usersListTitle", { count: 2 })).toBe("用户（2）");
      expect(i18n.t("studioExt.paramsPanelTitle")).toBe("参数");
    } finally {
      await i18n.changeLanguage("en");
    }
  });
});

function offenders(pattern: RegExp): string[] {
  return productionFiles()
    .filter((file) => pattern.test(readFileSync(file, "utf8")))
    .map((file) => relative(srcRoot, file).replaceAll("\\", "/"));
}

function translationEntries(bundle: unknown, prefix = ""): Array<[string, string]> {
  if (bundle === null || typeof bundle !== "object") return [];
  return Object.entries(bundle as Record<string, unknown>).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return typeof value === "string" ? [[path, value] as [string, string]] : translationEntries(value, path);
  });
}

function translationKeys(bundle: unknown, prefix = ""): string[] {
  return translationEntries(bundle, prefix).map(([key]) => key);
}
