import ast
import builtins
import json
import sys

ALLOWED_STDLIB = {
    "json",
    "math",
    "statistics",
    "decimal",
    "datetime",
    "re",
    "collections",
    "itertools",
    "functools",
    "typing",
    "hashlib",
    "base64",
    "uuid",
}

BLOCKED_MODULES = {
    "os",
    "sys",
    "subprocess",
    "socket",
    "http",
    "urllib",
    "requests",
    "shutil",
    "pathlib",
    "ctypes",
    "importlib",
    "builtins",
    "io",
    "pickle",
    "marshal",
    "pty",
    "fcntl",
    "signal",
    "threading",
    "multiprocessing",
    "asyncio",
    "venv",
    "inspect",
    "gc",
    "code",
    "codecs",
    "glob",
    "tempfile",
    "sqlite3",
    "posix",
    "nt",
    "_io",
    "_thread",
}

BLOCKED_NAMES = {
    "eval",
    "exec",
    "compile",
    "open",
    "__import__",
    "__builtins__",
    "__loader__",
    "__spec__",
    "getattr",
    "setattr",
    "delattr",
    "globals",
    "locals",
    "vars",
    "dir",
    "input",
    "breakpoint",
    "memoryview",
    "exit",
    "quit",
}

BLOCKED_ATTRS = {
    "gi_frame",
    "gi_code",
    "gi_yieldfrom",
    "cr_frame",
    "cr_code",
    "cr_await",
    "cr_origin",
    "ag_frame",
    "ag_code",
    "ag_await",
    "f_globals",
    "f_locals",
    "f_builtins",
    "f_back",
    "f_code",
    "co_code",
    "co_consts",
    "tb_frame",
    "tb_next",
    "tb_lineno",
    "func_globals",
    "func_code",
    "func_closure",
    "format",
    "format_map",
}


def fail(error_code, message, exit_code=1):
    sys.stdout.write(json.dumps({"ok": False, "errorCode": error_code, "message": str(message)}))
    sys.stdout.flush()
    sys.exit(exit_code)


def validate_ast(tree, allowed_modules):
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                root = alias.name.split(".")[0]
                if root in BLOCKED_MODULES or root not in allowed_modules:
                    fail("SQLAPI_SQL_REJECTED", f"Import '{alias.name}' is not permitted in python-transform sandbox", 2)
        elif isinstance(node, ast.ImportFrom):
            if node.level and node.level > 0:
                fail("SQLAPI_SQL_REJECTED", "Relative imports are not permitted in python-transform sandbox", 2)
            mod = node.module or ""
            root = mod.split(".")[0]
            if root in BLOCKED_MODULES or root not in allowed_modules:
                fail("SQLAPI_SQL_REJECTED", f"Import from '{mod}' is not permitted in python-transform sandbox", 2)
        elif isinstance(node, ast.Attribute):
            if node.attr.startswith("__") or node.attr.endswith("__") or node.attr in BLOCKED_ATTRS:
                fail("SQLAPI_SQL_REJECTED", f"Attribute access '{node.attr}' is not permitted in sandbox", 2)
        elif isinstance(node, ast.Name):
            if node.id.startswith("__") or node.id in BLOCKED_NAMES:
                fail("SQLAPI_SQL_REJECTED", f"Identifier '{node.id}' is not permitted in sandbox", 2)
        elif isinstance(node, ast.Call):
            if isinstance(node.func, ast.Name) and (node.func.id.startswith("__") or node.func.id in BLOCKED_NAMES):
                fail("SQLAPI_SQL_REJECTED", f"Call to '{node.func.id}' is not permitted in sandbox", 2)


def make_safe_builtins(allowed_modules):
    real_import = builtins.__import__

    def guarded_import(name, globals=None, locals=None, fromlist=(), level=0):
        if level != 0:
            raise ImportError("Relative imports are blocked in sandbox")
        root = str(name or "").split(".")[0]
        if root in BLOCKED_MODULES or root not in allowed_modules:
            raise ImportError(f"Module '{name}' is blocked in sandbox")
        return real_import(name, globals, locals, fromlist, 0)

    safe = {
        "__import__": guarded_import,
        "len": len,
        "range": range,
        "enumerate": enumerate,
        "zip": zip,
        "map": map,
        "filter": filter,
        "sorted": sorted,
        "reversed": reversed,
        "min": min,
        "max": max,
        "sum": sum,
        "abs": abs,
        "round": round,
        "all": all,
        "any": any,
        "bool": bool,
        "int": int,
        "float": float,
        "str": str,
        "list": list,
        "dict": dict,
        "set": set,
        "frozenset": frozenset,
        "tuple": tuple,
        "isinstance": isinstance,
        "issubclass": issubclass,
        "ValueError": ValueError,
        "TypeError": TypeError,
        "KeyError": KeyError,
        "IndexError": IndexError,
        "ZeroDivisionError": ZeroDivisionError,
        "RuntimeError": RuntimeError,
        "Exception": Exception,
        "None": None,
        "True": True,
        "False": False,
    }
    return safe


def main():
    try:
        payload = json.loads(sys.stdin.read() or "{}")
    except Exception as exc:
        fail("SQLAPI_VALIDATION_FAILED", f"Invalid python-transform payload: {exc}", 2)

    code = payload.get("code")
    if not isinstance(code, str) or not code.strip():
        fail("SQLAPI_VALIDATION_FAILED", "python-transform script code is required", 2)

    rows = payload.get("rows") if isinstance(payload.get("rows"), list) else []
    params = payload.get("params") if isinstance(payload.get("params"), dict) else {}
    max_rows_raw = payload.get("maxRows")
    try:
        max_rows = max(1, int(max_rows_raw)) if max_rows_raw is not None else 1000
    except Exception:
        max_rows = 1000

    extra_allowed = {
        str(pkg).split(".")[0].strip()
        for pkg in (payload.get("allowedPackages") or [])
        if isinstance(pkg, str) and pkg.strip()
    }
    allowed_modules = (ALLOWED_STDLIB | extra_allowed) - BLOCKED_MODULES

    try:
        tree = ast.parse(code, mode="exec")
    except SyntaxError as exc:
        fail("SQLAPI_VALIDATION_FAILED", f"Python syntax error: {exc}", 2)

    validate_ast(tree, allowed_modules)

    namespace = {"__builtins__": make_safe_builtins(allowed_modules)}
    try:
        compiled = compile(tree, "<python-transform>", "exec")
        exec(compiled, namespace, namespace)
    except Exception as exc:
        fail("SQLAPI_EXECUTION_FAILED", f"Transform initialization failed: {exc}", 1)

    transform_fn = namespace.get("transform")
    if not callable(transform_fn):
        fail("SQLAPI_VALIDATION_FAILED", "python-transform script must define callable transform(rows, params)", 2)

    try:
        raw_out = transform_fn(rows, params)
    except Exception as exc:
        fail("SQLAPI_EXECUTION_FAILED", f"Transform execution failed: {exc}", 1)

    if isinstance(raw_out, dict):
        normalized = [raw_out]
    elif isinstance(raw_out, list):
        normalized = raw_out
    else:
        fail("SQLAPI_CONTRACT_MISMATCH", "transform(rows, params) must return a list of dicts or a dict", 1)

    for idx, item in enumerate(normalized):
        if not isinstance(item, dict):
            fail("SQLAPI_CONTRACT_MISMATCH", f"Output row at index {idx} must be a dict", 1)

    truncated = len(normalized) > max_rows
    bounded = normalized[:max_rows]
    try:
        encoded = json.dumps({"ok": True, "rows": bounded, "truncated": truncated}, default=str)
    except Exception as exc:
        fail("SQLAPI_EXECUTION_FAILED", f"Failed to serialize transform output: {exc}", 1)

    sys.stdout.write(encoded)
    sys.stdout.flush()


if __name__ == "__main__":
    main()
