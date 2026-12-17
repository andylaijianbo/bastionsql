package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"time"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/engine/executor"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/store"
)

type workflowValues struct {
	inputs map[string]any
	steps  map[string][]map[string]any
}

func (v workflowValues) value(expr string, row map[string]any) (any, bool) {
	if text, ok := strings.CutPrefix(expr, "const:"); ok {
		var value any
		err := json.Unmarshal([]byte(text), &value)
		return value, err == nil
	}
	group, path, _ := strings.Cut(expr, ".")
	var fields map[string]any
	switch group {
	case "input":
		fields = v.inputs
	case "row":
		fields = row
	case "steps":
		step, k, _ := strings.Cut(path, ".")
		if len(v.steps[step]) == 0 {
			return nil, false
		}
		fields = v.steps[step][0]
		path = k
	}
	value, ok := fields[path]
	return value, ok
}

type workflowStepStatus struct {
	ID        string `json:"id"`
	State     string `json:"state"`
	Code      string `json:"code,omitempty"`
	Release   int    `json:"release,omitempty"`
	Truncated bool   `json:"truncated,omitempty"`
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
			var expected any
			_ = json.Unmarshal(step.When.Equals, &expected)
			// JSON numbers can arrive as either an integer or a float from a driver.
			raw, err := json.Marshal(actual)
			var comparable any
			if err == nil {
				_ = json.Unmarshal(raw, &comparable)
			}
			if !ok || !reflect.DeepEqual(comparable, expected) {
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
				return executor.ExecutionOutcome{}, berr.New(code, fmt.Sprintf("Workflow step %q (%s) failed: %s", step.ID, step.APIID, err), map[string]any{"stepId": step.ID, "apiId": step.APIID})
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
	merged := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		out := map[string]any{}
		for field, ref := range w.Output {
			if val, ok := v.value(ref, row); ok {
				out[field] = val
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
