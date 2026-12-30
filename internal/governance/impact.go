package governance

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/params"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

type ContractChange struct {
	Code    string `json:"code"`
	Subject string `json:"subject"`
	Channel string `json:"channel"`
	Field   string `json:"field,omitempty"`
}

type ConsumerImpact struct {
	ConsumerID string           `json:"consumerId"`
	BindingID  string           `json:"bindingId"`
	Changes    []ContractChange `json:"changes"`
}

type ImpactReport struct {
	ApplicationSmoke  []ApplicationSmoke `json:"applicationSmoke,omitempty"`
	CandidateID       string             `json:"candidateId"`
	APIID             string             `json:"apiId"`
	Environment       string             `json:"environment"`
	BaseRelease       int                `json:"baseRelease"`
	Compatibility     []ContractChange   `json:"compatibility"`
	Permissions       []ContractChange   `json:"permissions"`
	Bindings          []ConsumerImpact   `json:"bindings"`
	ObservedSince     time.Time          `json:"observedSince"`
	Incomplete        bool               `json:"incomplete"`
	ObservedConsumers []string           `json:"observedConsumers"`
}

func (s *Service) CandidateImpact(ctx context.Context, id string) (*ImpactReport, error) {
	cand, err := s.getCandidateOrErr(ctx, id)
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	out := &ImpactReport{CandidateID: id, APIID: cand.APIID, Environment: cand.Environment, BaseRelease: cand.BaseReleaseNo, ObservedSince: now.AddDate(0, 0, -30),
		Compatibility: []ContractChange{}, Permissions: []ContractChange{}, Bindings: []ConsumerImpact{}}
	if cand.State == store.CandidateActivated {
		events, err := s.store.ListResourceAudit(ctx, "candidate", id, applicationSmokeAction, 20)
		if err != nil {
			return nil, err
		}
		for _, ev := range events {
			var evidence ApplicationSmoke
			if err := json.Unmarshal([]byte(ev.MetadataJSON), &evidence); err != nil {
				return nil, err
			}
			out.ApplicationSmoke = append(out.ApplicationSmoke, evidence)
		}
	}
	if cand.BaseReleaseNo > 0 {
		base, err := s.store.GetReleaseVersion(ctx, cand.APIID, cand.Environment, cand.BaseReleaseNo)
		if err != nil {
			return nil, err
		}
		if base == nil {
			return nil, berr.New(berr.CodeExecutionFailed, fmt.Sprintf("Base release %d is unavailable", cand.BaseReleaseNo))
		}
		_, before, err := contract.CompileStored(cand.APIID, base.DefinitionJSON)
		if err != nil {
			return nil, err
		}
		_, after, err := contract.CompileStored(cand.APIID, cand.DefinitionJSON)
		if err != nil {
			return nil, err
		}
		out.compare(before, after)
	}
	bindings, err := s.store.ListBindings(ctx, store.BindingFilter{APIID: cand.APIID, Environment: cand.Environment})
	if err != nil {
		return nil, err
	}
	all := append(slices.Clone(out.Compatibility), out.Permissions...)
	for _, b := range bindings {
		if !b.ActiveAt(now) {
			continue
		}
		impact := ConsumerImpact{ConsumerID: b.ConsumerID, BindingID: b.ID, Changes: []ContractChange{}}
		for _, ch := range all {
			if ch.Field == "" || len(b.AllowedFields) == 0 || slices.ContainsFunc(b.AllowedFields, func(f string) bool { return strings.EqualFold(f, ch.Field) }) {
				impact.Changes = append(impact.Changes, ch)
			}
		}
		out.Bindings = append(out.Bindings, impact)
	}
	sort.Slice(out.Bindings, func(i, j int) bool { return out.Bindings[i].BindingID < out.Bindings[j].BindingID })
	out.ObservedConsumers, err = s.store.ListRecentConsumers(ctx, cand.APIID, cand.Environment, out.ObservedSince)
	if err != nil {
		return nil, err
	}
	out.Incomplete, err = s.store.InvocationWindowIncomplete(ctx, cand.Environment, out.ObservedSince, now)
	if out.ObservedConsumers == nil {
		out.ObservedConsumers = []string{}
	}
	return out, err
}

func parameterSource(p params.ParamDef, method string) string {
	if p.Source != "" {
		return strings.ToUpper(p.Source)
	}
	switch method {
	case "GET", "DELETE", "HEAD":
		return "QUERY"
	default:
		return "BODY"
	}
}

func (r *ImpactReport) compare(old, cur *contract.CapabilityIR) {
	compat := func(code, subject, channel, field string) {
		r.Compatibility = append(r.Compatibility, ContractChange{code, subject, channel, field})
	}
	perm := func(code, subject, field string) {
		r.Permissions = append(r.Permissions, ContractChange{code, subject, "HTTP/MCP", field})
	}
	if old.Path != cur.Path || old.Method != cur.Method {
		compat("ROUTE_CHANGED", old.Method+" "+old.Path+" → "+cur.Method+" "+cur.Path, "HTTP", "")
	}
	if old.ToolName != cur.ToolName || old.Toolset != cur.Toolset {
		compat("TOOL_DISCOVERY_CHANGED", cur.ToolName, "MCP", "")
	}
	if old.SideEffect != cur.SideEffect || old.Kind != cur.Kind {
		compat("CAPABILITY_CHANGED", string(cur.Kind), "HTTP/MCP", "")
	}
	if !reflect.DeepEqual(old.Workflow, cur.Workflow) {
		compat("WORKFLOW_CHANGED", "workflow", "HTTP/MCP", "")
	}
	if !reflect.DeepEqual(old.Pagination, cur.Pagination) {
		compat("PAGINATION_CHANGED", "pagination", "HTTP/MCP", "")
	}
	previous := map[string]params.ParamDef{}
	for _, p := range old.Params {
		previous[p.Name] = p
	}
	for _, p := range cur.Params {
		prev, ok := previous[p.Name]
		if p.Required && (!ok || !prev.Required) {
			compat("PARAMETER_NOW_REQUIRED", p.Name, "HTTP/MCP", "")
		}
		if !ok {
			continue
		}
		delete(previous, p.Name)
		if !strings.EqualFold(prev.Type, p.Type) || parameterSource(prev, old.Method) != parameterSource(p, cur.Method) {
			compat("PARAMETER_SHAPE_CHANGED", p.Name, "HTTP/MCP", "")
		}
		if prev.Pattern != p.Pattern || !slices.Equal(prev.Enum, p.Enum) || !reflect.DeepEqual(prev.Min, p.Min) || !reflect.DeepEqual(prev.Max, p.Max) || !reflect.DeepEqual(prev.MaxLength, p.MaxLength) {
			compat("PARAMETER_CONSTRAINT_CHANGED", p.Name, "HTTP/MCP", "")
		}
	}
	for _, p := range old.Params {
		if _, ok := previous[p.Name]; ok {
			compat("PARAMETER_REMOVED", p.Name, "HTTP/MCP", "")
		}
	}
	fields := map[string]contract.FieldDef{}
	for _, f := range old.Fields {
		fields[f.Name] = f
	}
	for _, f := range cur.Fields {
		prev, ok := fields[f.Name]
		delete(fields, f.Name)
		if !ok {
			if f.Permission != contract.FieldDenied {
				perm("FIELD_NEWLY_VISIBLE", f.Name, f.Name)
			}
			continue
		}
		if !strings.EqualFold(prev.Type, f.Type) && prev.Permission != contract.FieldDenied {
			compat("FIELD_TYPE_CHANGED", f.Name, "HTTP/MCP", f.Name)
		}
		if permRank(prev.Permission) < permRank(f.Permission) {
			perm("FIELD_ACCESS_WIDENED", f.Name, f.Name)
		}
		if permRank(prev.Permission) > permRank(f.Permission) {
			perm("FIELD_ACCESS_NARROWED", f.Name, f.Name)
			compat("FIELD_PROJECTION_CHANGED", f.Name, "HTTP/MCP", f.Name)
		}
		if prev.Permission == contract.FieldMasked && f.Permission == contract.FieldMasked && prev.Mask != f.Mask {
			perm("FIELD_MASK_CHANGED", f.Name, f.Name)
		}
	}
	for _, f := range old.Fields {
		if _, ok := fields[f.Name]; ok && f.Permission != contract.FieldDenied {
			compat("FIELD_REMOVED", f.Name, "HTTP/MCP", f.Name)
		}
	}
	if !reflect.DeepEqual(old.Agentic, cur.Agentic) {
		perm("DELEGATION_POLICY_CHANGED", "agentic", "")
	}
}
