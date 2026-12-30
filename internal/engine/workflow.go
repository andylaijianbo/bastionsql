package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math/big"
	"reflect"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/engine/executor"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

type workflowValues struct {
	inputs map[string]any
	steps  map[string][]map[string]any
}

func (v workflowValues) value(expr string, row map[string]any) (any, bool) {
	return v.evalRef(contract.ParseWorkflowRef(expr), nil, false, row)
}

func (v workflowValues) evalRef(ref contract.WorkflowRef, preConst any, hasConst bool, row map[string]any) (any, bool) {
	var fields map[string]any
	switch ref.Kind {
	case contract.RefConst:
		if hasConst {
			return preConst, true
		}
		var value any
		err := json.Unmarshal(ref.Const, &value)
		return value, err == nil
	case contract.RefInput:
		fields = v.inputs
	case contract.RefRow:
		fields = row
	case contract.RefStep:
		if len(v.steps[ref.Step]) == 0 {
			return nil, false
		}
		fields = v.steps[ref.Step][0]
	}
	value, ok := fields[ref.Field]
	return value, ok
}

type workflowStepStatus struct {
	ID        string `json:"id"`
	State     string `json:"state"`
	Code      string `json:"code,omitempty"`
	Release   int    `json:"release,omitempty"`
	Truncated bool   `json:"truncated,omitempty"`
}

func decodeJSONValue(raw []byte) (any, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	err := dec.Decode(&v)
	return v, err
}

func jsonValueEqual(a, b any) bool {
	na, aIsNum := a.(json.Number)
	nb, bIsNum := b.(json.Number)
	if aIsNum && bIsNum {
		ra, okA := new(big.Rat).SetString(na.String())
		rb, okB := new(big.Rat).SetString(nb.String())
		return okA && okB && ra.Cmp(rb) == 0
	}
	return reflect.DeepEqual(a, b)
}

func (s *ExecutionService) executeWorkflow(ctx context.Context, req ConsumeRequest, consumer *store.ConsumerRecord, ir *contract.CapabilityIR, inputs map[string]any) (executor.ExecutionOutcome, error) {
	ctx, cancel := context.WithTimeout(ctx, time.Duration(ir.Limits.TimeoutMs)*time.Millisecond)
	defer cancel()
	w := ir.Workflow
	v := workflowValues{inputs: inputs, steps: map[string][]map[string]any{}}
	states := []workflowStepStatus{}
	truncated := false
	for _, step := range w.Steps {
		if err := ctx.Err(); err != nil {
			return executor.ExecutionOutcome{}, err
		}
		if step.When != nil {
			actual, ok := v.value(step.When.Ref, nil)
			// Compare numbers as exact rationals so int64 values above 2^53 are not
			// rounded to the same float64 by the JSON decoder.
			expected, expErr := decodeJSONValue(step.When.Equals)
			// JSON numbers can arrive as either an integer or a float from a driver.
			raw, err := json.Marshal(actual)
			var comparable any
			if err == nil {
				comparable, err = decodeJSONValue(raw)
			}
			if !ok || expErr != nil || err != nil || !jsonValueEqual(comparable, expected) {
				states = append(states, workflowStepStatus{ID: step.ID, State: "skipped"})
				continue
			}
		}
		response, err := s.workflowChild(ctx, req, consumer, step, v)
		if ctx.Err() != nil {
			return executor.ExecutionOutcome{}, ctx.Err()
		}
		if err != nil {
			code := errCodeOr(err, berr.CodeExecutionFailed)
			if step.OnError != "continue" || code == berr.CodeForbidden || code == berr.CodeUnauthenticated || code == berr.CodeOBORequired || code == berr.CodeFieldDenied {
				msg := fmt.Sprintf("Workflow step %q (%s) failed", step.ID, step.APIID)
				// Carry the child step's client-safe message; any raw error text
				// stays in the cause for logs.
				if be, ok := berr.AsBastionError(err); ok {
					msg += ": " + be.Message
				}
				return executor.ExecutionOutcome{}, berr.Internal(code, msg, err, map[string]any{"stepId": step.ID, "apiId": step.APIID})
			}
			states = append(states, workflowStepStatus{ID: step.ID, State: "failed", Code: code})
			continue
		}
		v.steps[step.ID] = response.Data
		if step.ID == w.RowsFrom {
			truncated = response.Meta.Truncated
		}
		states = append(states, workflowStepStatus{ID: step.ID, State: "completed", Release: response.Meta.Release, Truncated: response.Meta.Truncated})
	}
	rows := []map[string]any{nil}
	if w.RowsFrom != "" {
		rows = v.steps[w.RowsFrom]
	}
	if len(rows) > ir.Limits.MaxRows {
		truncated = true
		rows = rows[:ir.Limits.MaxRows]
	}
	type compiledOutput struct {
		field    string
		ref      contract.WorkflowRef
		hasConst bool
		constVal any
		constOK  bool
	}
	outputs := make([]compiledOutput, 0, len(w.Output))
	for field, expr := range w.Output {
		ref := contract.ParseWorkflowRef(expr)
		co := compiledOutput{field: field, ref: ref}
		if ref.Kind == contract.RefConst {
			co.hasConst = true
			co.constOK = json.Unmarshal(ref.Const, &co.constVal) == nil
		}
		outputs = append(outputs, co)
	}
	merged := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		out := make(map[string]any, len(outputs))
		for _, co := range outputs {
			if co.hasConst {
				if co.constOK {
					out[co.field] = co.constVal
				}
				continue
			}
			if val, ok := v.evalRef(co.ref, nil, false, row); ok {
				out[co.field] = val
			}
		}
		merged = append(merged, out)
	}
	return executor.ExecutionOutcome{Rows: merged, RowCount: len(merged), Truncated: truncated, Metadata: map[string]any{"steps": states}}, nil
}

func (s *ExecutionService) workflowChild(ctx context.Context, parent ConsumeRequest, consumer *store.ConsumerRecord, step contract.WorkflowStep, v workflowValues) (*ConsumeResponse, error) {
	child := ConsumeRequest{APIID: step.APIID, Environment: parent.Environment, Channel: parent.Channel, Mode: parent.Mode,
		ConsumerOverride: consumer, ClientIP: parent.ClientIP, AgentSessionID: parent.AgentSessionID,
		DelegatedUserToken: parent.DelegatedUserToken, OBOAccountOverride: parent.OBOAccountOverride, MaxResponseBytes: 256 * 1024}
	if parent.Mode == "smoke" {
		child.Channel = store.ChannelWorkflowStep
	}
	// Only authoring-plane acceptance/debug calls receive an internal binding.
	if parent.BindingOverride != nil && parent.ReleaseOverride != nil {
		child.Channel = store.ChannelAcceptanceStep
		if parent.Channel == store.ChannelDebug {
			child.Channel = store.ChannelWorkflowDebug
		}
		child.BindingOverride = &store.AccessBindingRecord{ID: parent.BindingOverride.ID, ConsumerID: consumer.ID, APIID: step.APIID, Environment: parent.Environment, RateLimitPerMin: 1000}
		child.ReleaseOverride = store.AcceptanceRelease(ctx, step.APIID, parent.Environment)
	}
	rel, route, err := s.resolveRelease(ctx, child, child.Environment)
	if err != nil {
		return nil, err
	}
	if rel == nil {
		return nil, berr.New(berr.CodeNotFound, "Published step API not found in this environment")
	}
	_, ir, err := compileRelease(step.APIID, rel, route)
	if err != nil {
		return nil, err
	}
	if ir.SideEffect != "read" || ir.Kind == contract.KindWorkflow {
		return nil, berr.New(berr.CodeForbidden, "Workflow steps require a read-only leaf API")
	}
	child.CompiledRouteOverride = route
	child.Params = map[string]any{}
	for name, ref := range step.Params {
		val, ok := v.value(ref, nil)
		if !ok {
			return nil, berr.New(berr.CodeValidationFailed, "Missing workflow input for "+name)
		}
		child.Params[name] = val
	}
	response, err := s.ExecuteConsume(ctx, child)
	if err != nil {
		return nil, err
	}
	// Cache hits carry the projected rows in their serialized form.
	if response.Data == nil && len(response.RawData) > 0 {
		decoder := json.NewDecoder(bytes.NewReader(response.RawData))
		decoder.UseNumber()
		if err := decoder.Decode(&response.Data); err != nil {
			return nil, err
		}
	}
	return &response, nil
}
