// Package starlarktransform executes user-supplied Starlark transform scripts
// in-process with pure built-ins and the json module only (zero file, network,
// or environment IO), enforced by hard execution-step and timeout limits.
package starlarktransform

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	sjson "go.starlark.net/lib/json"
	"go.starlark.net/starlark"
	"go.starlark.net/syntax"
)

const (
	DefaultMaxSteps = 200_000
	CapMaxSteps     = 2_000_000

	maxScriptBytes = 64 * 1024
	maxOutputBytes = 8 * 1024 * 1024
	defaultTimeout = 3 * time.Second
	minimumTimeout = 10 * time.Millisecond
)

// Result is the transformed output produced by transform(payload).
type Result struct {
	Rows      []map[string]any
	Truncated bool
}

const maxCompiledPrograms = 128

// Runner executes Starlark transform scripts without external IO.
type Runner struct {
	progMu sync.RWMutex
	progs  map[[32]byte]*starlark.Program
}

// NewRunner creates a stateless, zero-IO Starlark transform runner with a
// bounded compiled-program cache.
func NewRunner() *Runner {
	return &Runner{progs: make(map[[32]byte]*starlark.Program, 16)}
}

func (r *Runner) compile(script string) (*starlark.Program, error) {
	key := sha256.Sum256([]byte(script))
	if r != nil {
		r.progMu.RLock()
		prog, ok := r.progs[key]
		r.progMu.RUnlock()
		if ok {
			return prog, nil
		}
	}
	_, prog, err := starlark.SourceProgramOptions(fileOptions, "<bastionsql-transform>", script, predeclaredNames)
	if err != nil {
		return nil, err
	}
	if r != nil {
		r.progMu.Lock()
		if r.progs == nil {
			r.progs = make(map[[32]byte]*starlark.Program, 16)
		}
		if len(r.progs) >= maxCompiledPrograms {
			clear(r.progs)
		}
		r.progs[key] = prog
		r.progMu.Unlock()
	}
	return prog, nil
}

func predeclaredNames(name string) bool { return name == "json" }

var fileOptions = &syntax.FileOptions{
	Set:             true,
	While:           true,
	TopLevelControl: true,
	GlobalReassign:  true,
	Recursion:       false,
}

// Transform runs script's transform(payload) function and decodes its return
// value as either a list of dicts or a dict envelope {"rows": [...], "truncated": bool}.
func (r *Runner) Transform(ctx context.Context, script string, payload any, timeout time.Duration, maxSteps int) (Result, error) {
	if strings.TrimSpace(script) == "" || len(script) > maxScriptBytes {
		return Result{}, berr.New(berr.CodeValidationFailed, "starlark.script must be between 1 and 65536 bytes")
	}
	if timeout <= 0 {
		timeout = defaultTimeout
	} else if timeout < minimumTimeout {
		timeout = minimumTimeout
	}
	if maxSteps <= 0 {
		maxSteps = DefaultMaxSteps
	} else if maxSteps > CapMaxSteps {
		maxSteps = CapMaxSteps
	}

	inputJSON, err := json.Marshal(payload)
	if err != nil {
		return Result{}, berr.Internal(berr.CodeValidationFailed, "Encode starlark transform input", err)
	}

	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	// Decode payload into a Starlark value on a helper thread so payload
	// parsing steps do not consume the user script's execution budget.
	prepThread := &starlark.Thread{
		Name:  "starlark-transform-prep",
		Print: func(*starlark.Thread, string) {},
	}
	stopPrep := context.AfterFunc(runCtx, func() { prepThread.Cancel("timeout") })
	argVal, err := decodeJSONToStarlark(prepThread, string(inputJSON))
	stopPrep()
	if err != nil {
		return Result{}, classifyError(runCtx, ctx, timeout, maxSteps, false, err)
	}

	prog, err := r.compile(script)
	if err != nil {
		return Result{}, berr.Internal(berr.CodeExecutionFailed, "Starlark transform failed", err)
	}

	var stepLimitHit atomic.Bool
	thread := &starlark.Thread{
		Name:  "starlark-transform",
		Print: func(*starlark.Thread, string) {},
		OnMaxSteps: func(t *starlark.Thread) {
			stepLimitHit.Store(true)
			t.Cancel("too many steps")
		},
	}
	thread.SetMaxExecutionSteps(uint64(maxSteps))

	stopRun := context.AfterFunc(runCtx, func() { thread.Cancel("timeout") })
	defer stopRun()

	predeclared := starlark.StringDict{
		"json": sjson.Module,
	}
	globals, err := prog.Init(thread, predeclared)
	if err != nil {
		return Result{}, classifyError(runCtx, ctx, timeout, maxSteps, stepLimitHit.Load(), err)
	}
	fnVal, ok := globals["transform"]
	if !ok {
		return Result{}, berr.New(berr.CodeValidationFailed, "Starlark script must define transform(payload)")
	}
	fn, ok := fnVal.(starlark.Callable)
	if !ok {
		return Result{}, berr.New(berr.CodeValidationFailed, "Starlark transform must be callable")
	}

	outVal, err := starlark.Call(thread, fn, starlark.Tuple{argVal}, nil)
	if err != nil {
		return Result{}, classifyError(runCtx, ctx, timeout, maxSteps, stepLimitHit.Load(), err)
	}
	switch outVal.(type) {
	case *starlark.List, *starlark.Dict:
	default:
		return Result{}, berr.New(berr.CodeExecutionFailed, "Starlark transform must return a list of dicts or {\"rows\": [...]}")
	}

	encThread := &starlark.Thread{
		Name:  "starlark-transform-encode",
		Print: func(*starlark.Thread, string) {},
	}
	stopEnc := context.AfterFunc(runCtx, func() { encThread.Cancel("timeout") })
	encoded, err := encodeStarlarkToJSON(encThread, outVal)
	stopEnc()
	if err != nil {
		if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
			return Result{}, berr.New(berr.CodeTimeout, fmt.Sprintf("Starlark transform exceeded %s", timeout), map[string]any{"retry": false})
		}
		return Result{}, berr.Internal(berr.CodeExecutionFailed, "Starlark transform result is not JSON-serializable", err)
	}
	if len(encoded) > maxOutputBytes {
		return Result{}, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Starlark transform output exceeds %d bytes", maxOutputBytes))
	}
	return decodeResult([]byte(encoded))
}

func classifyError(runCtx, parentCtx context.Context, timeout time.Duration, maxSteps int, stepLimitHit bool, err error) error {
	if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
		return berr.New(berr.CodeTimeout, fmt.Sprintf("Starlark transform exceeded %s", timeout), map[string]any{"retry": false})
	}
	if errors.Is(parentCtx.Err(), context.Canceled) {
		return berr.New(berr.CodeTimeout, "Starlark transform canceled", map[string]any{"retry": false})
	}
	if stepLimitHit {
		return berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Starlark transform exceeded max execution steps (%d)", maxSteps))
	}
	return berr.Internal(berr.CodeExecutionFailed, "Starlark transform failed", err)
}

func decodeJSONToStarlark(thread *starlark.Thread, raw string) (starlark.Value, error) {
	fn, err := sjson.Module.Attr("decode")
	if err != nil {
		return nil, err
	}
	return starlark.Call(thread, fn, starlark.Tuple{starlark.String(raw)}, nil)
}

func encodeStarlarkToJSON(thread *starlark.Thread, val starlark.Value) (string, error) {
	fn, err := sjson.Module.Attr("encode")
	if err != nil {
		return "", err
	}
	res, err := starlark.Call(thread, fn, starlark.Tuple{val}, nil)
	if err != nil {
		return "", err
	}
	s, ok := res.(starlark.String)
	if !ok {
		return "", fmt.Errorf("json.encode returned %s", res.Type())
	}
	return string(s), nil
}

func decodeResult(raw []byte) (Result, error) {
	var rows []map[string]any
	if err := json.Unmarshal(raw, &rows); err == nil {
		if rows == nil {
			rows = []map[string]any{}
		}
		for _, row := range rows {
			if row == nil {
				return Result{}, berr.New(berr.CodeExecutionFailed, "Starlark transform list items must be dicts")
			}
		}
		return Result{Rows: rows}, nil
	}
	var rawEnv map[string]json.RawMessage
	if err := json.Unmarshal(raw, &rawEnv); err != nil {
		return Result{}, berr.New(berr.CodeExecutionFailed, "Starlark transform must return a list of dicts or {\"rows\": [...]}")
	}
	rowsRaw, hasRows := rawEnv["rows"]
	if !hasRows {
		return Result{}, berr.New(berr.CodeExecutionFailed, "Starlark transform dict must contain a \"rows\" list")
	}
	var envRows []map[string]any
	if err := json.Unmarshal(rowsRaw, &envRows); err != nil || envRows == nil {
		return Result{}, berr.New(berr.CodeExecutionFailed, "Starlark transform \"rows\" must be a list of dicts")
	}
	for _, row := range envRows {
		if row == nil {
			return Result{}, berr.New(berr.CodeExecutionFailed, "Starlark transform \"rows\" items must be dicts")
		}
	}
	var truncated bool
	if tRaw, has := rawEnv["truncated"]; has {
		if err := json.Unmarshal(tRaw, &truncated); err != nil {
			return Result{}, berr.New(berr.CodeExecutionFailed, "Starlark transform \"truncated\" must be a boolean")
		}
	}
	return Result{Rows: envRows, Truncated: truncated}, nil
}
