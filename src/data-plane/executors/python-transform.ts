import type {
  CapabilityExecutor,
  ExecutionContext,
  ExecutionOutcome,
  PythonTransformExecutorOptions
} from "./types.ts";

const fs = require("node:fs") as typeof import("node:fs");
const path = require("node:path") as typeof import("node:path");
const { spawn, spawnSync } = require("node:child_process") as typeof import("node:child_process");

interface KernelErrorConstructor {
  new (code: string, message: string, details?: Record<string, unknown>): Error & {
    code: string;
    traceId: string;
    details: Record<string, unknown>;
  };
}

interface PythonBinarySpec {
  command: string;
  prefixArgs: string[];
}

const { CODES, KernelError } = require("../../kernel/errors") as {
  CODES: Record<string, string>;
  KernelError: KernelErrorConstructor;
};
const { listPackages } = require("../../kernel/governance") as {
  listPackages: () => Array<{ name: string }>;
};

const RUNNER_PATH = path.resolve(__dirname, "python-runner.py");
const DEFAULT_MAX_OUTPUT_BYTES = 512 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;
const cachedPythonByOverride = new Map<string, PythonBinarySpec>();

function resolvePython3Binary(override?: string): PythonBinarySpec {
  const cacheKey = override || process.env.DATAAPI_PYTHON_BIN || "__default__";
  const cached = cachedPythonByOverride.get(cacheKey);
  if (cached) return cached;

  const repoVenvWin = path.resolve(__dirname, "../../../tools/mcp-python-client/.venv/Scripts/python.exe");
  const repoVenvPosix = path.resolve(__dirname, "../../../tools/mcp-python-client/.venv/bin/python");

  const candidates: PythonBinarySpec[] = [];
  if (override) candidates.push({ command: override, prefixArgs: [] });
  if (process.env.DATAAPI_PYTHON_BIN) candidates.push({ command: process.env.DATAAPI_PYTHON_BIN, prefixArgs: [] });
  if (fs.existsSync(repoVenvWin)) candidates.push({ command: repoVenvWin, prefixArgs: [] });
  if (fs.existsSync(repoVenvPosix)) candidates.push({ command: repoVenvPosix, prefixArgs: [] });
  candidates.push({ command: "python3", prefixArgs: [] });
  if (process.platform === "win32") {
    candidates.push({ command: "py", prefixArgs: ["-3"] });
  }
  candidates.push({ command: "python", prefixArgs: [] });

  for (const candidate of candidates) {
    try {
      const res = spawnSync(
        candidate.command,
        [...candidate.prefixArgs, "-c", "import sys; print(sys.version_info[0])"],
        { encoding: "utf8", timeout: 3000, windowsHide: true }
      );
      if (res.status === 0) {
        const major = Number(String(res.stdout || "").trim());
        if (Number.isInteger(major) && major >= 3) {
          cachedPythonByOverride.set(cacheKey, candidate);
          return candidate;
        }
      }
    } catch {
      // Try next Python 3 candidate.
    }
  }

  throw new KernelError(
    CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
    "Python 3 interpreter not available for python-transform executor",
    { retry: false }
  );
}

function extractPythonScript(context: ExecutionContext): string {
  const def = (context.definition || {}) as Record<string, unknown>;
  const api = (def.api && typeof def.api === "object" ? def.api : {}) as Record<string, unknown>;
  const raw = def.python ?? api.python ?? def.script ?? context.metadata?.python;
  return typeof raw === "string" ? raw : "";
}

function buildSanitizedEnv(): Record<string, string> {
  const env: Record<string, string> = {
    PYTHONNOUSERSITE: "1",
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONUTF8: "1"
  };
  if (process.env.PATH) env.PATH = process.env.PATH;
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  return env;
}

function runPythonSandbox({
  binary,
  code,
  rows,
  params,
  maxRows,
  timeoutMs,
  allowedPackages,
  maxOutputBytes
}: {
  binary: PythonBinarySpec;
  code: string;
  rows: Array<Record<string, unknown>>;
  params: Record<string, unknown>;
  maxRows: number;
  timeoutMs: number;
  allowedPackages: string[];
  maxOutputBytes: number;
}): Promise<{ rows: Array<Record<string, unknown>>; truncated: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary.command, [...binary.prefixArgs, "-I", RUNNER_PATH], {
      env: buildSanitizedEnv(),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;

    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        try {
          child.kill();
        } catch {}
      }
      finishError(
        new KernelError(CODES.SQLAPI_TIMEOUT, `python-transform execution exceeded timeout limit of ${timeoutMs} ms`, {
          retry: true
        })
      );
    }, Math.max(10, timeoutMs));

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxOutputBytes) {
        try {
          child.kill("SIGKILL");
        } catch {
          try {
            child.kill();
          } catch {}
        }
        finishError(
          new KernelError(
            CODES.SQLAPI_PAYLOAD_TOO_LARGE,
            `python-transform output exceeded maximum budget of ${maxOutputBytes} bytes`,
            { maxOutputBytes }
          )
        );
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_STDERR_BYTES) return;
      const slice = stderrBytes + chunk.length > MAX_STDERR_BYTES
        ? chunk.subarray(0, MAX_STDERR_BYTES - stderrBytes)
        : chunk;
      stderrBytes += slice.length;
      stderrChunks.push(slice);
    });

    child.on("error", (err) => {
      finishError(
        new KernelError(CODES.SQLAPI_EXECUTION_FAILED, `Failed to start Python sandbox: ${err.message}`, { retry: false })
      );
    });

    child.on("close", () => {
      if (settled || timedOut) return;
      clearTimeout(timer);
      settled = true;

      const stdout = Buffer.concat(stdoutChunks).toString("utf8").trim();
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = stdout ? (JSON.parse(stdout) as Record<string, unknown>) : null;
      } catch {
        parsed = null;
      }

      if (parsed && parsed.ok === true && Array.isArray(parsed.rows)) {
        resolve({
          rows: parsed.rows as Array<Record<string, unknown>>,
          truncated: Boolean(parsed.truncated)
        });
        return;
      }

      if (parsed && parsed.ok === false) {
        const codeStr = typeof parsed.errorCode === "string" && CODES[parsed.errorCode]
          ? CODES[parsed.errorCode]
          : CODES.SQLAPI_EXECUTION_FAILED;
        const msg = typeof parsed.message === "string" ? parsed.message : "python-transform execution failed";
        reject(new KernelError(codeStr, msg, { retry: false }));
        return;
      }

      reject(
        new KernelError(
          CODES.SQLAPI_EXECUTION_FAILED,
          stderr ? `python-transform process error: ${stderr.slice(0, 300)}` : "python-transform returned invalid output",
          { retry: false }
        )
      );
    });

    const input = JSON.stringify({ code, rows, params, maxRows, allowedPackages });
    child.stdin.end(input, "utf8");
  });
}

/**
 * Create a process-isolated, AST-guarded `python-transform` capability executor.
 */
function createPythonTransformExecutor(options: PythonTransformExecutorOptions = {}): CapabilityExecutor {
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

  return {
    kind: "python-transform",

    async execute(context: ExecutionContext): Promise<ExecutionOutcome> {
      const code = extractPythonScript(context);
      if (!code.trim()) {
        throw new KernelError(
          CODES.SQLAPI_VALIDATION_FAILED,
          "Python script is required for python-transform capability",
          { retry: false }
        );
      }

      const dsId = context.dataSourceId || "default";
      const environment = context.environment || "prod";
      let inputRows: Array<Record<string, unknown>> = [];

      if (typeof context.sql === "string" && context.sql.trim() !== "") {
        if (!options.datasources) {
          throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "Data source executor is unavailable", {
            retry: false
          });
        }
        if (typeof options.datasources.get === "function") {
          const dsRecord = await options.datasources.get(dsId);
          const dsEnvironment = dsRecord && dsRecord.environment ? dsRecord.environment : "prod";
          if (dsEnvironment !== environment) {
            throw new KernelError(
              CODES.SQLAPI_FORBIDDEN,
              `Data source '${dsId}' is scoped to environment '${dsEnvironment}' and cannot serve '${environment}'`,
              { retry: false }
            );
          }
        }
        const queryOutcome = await options.datasources.executeQuery(dsId, {
          sql: context.sql,
          params: context.params || {},
          timeoutMs: context.timeoutMs,
          maxRows: context.maxRows
        });
        inputRows = Array.isArray(queryOutcome.rows) ? queryOutcome.rows : [];
      }

      const binary = resolvePython3Binary(options.pythonBin);
      const allowedPackages =
        Array.isArray(options.allowedPackages) && options.allowedPackages.length > 0
          ? options.allowedPackages
          : listPackages().map((p) => p.name);

      const result = await runPythonSandbox({
        binary,
        code,
        rows: inputRows,
        params: context.params || {},
        maxRows: context.maxRows,
        timeoutMs: context.timeoutMs,
        allowedPackages,
        maxOutputBytes
      });

      return {
        rows: result.rows,
        rowCount: result.rows.length,
        truncated: result.truncated,
        metadata: {
          executor: "python-transform",
          inputRowCount: inputRows.length
        }
      };
    }
  };
}

module.exports = {
  createPythonTransformExecutor,
  resolvePython3Binary
};
