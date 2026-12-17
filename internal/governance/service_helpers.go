package governance

import (
	"context"
	"encoding/json"
	"log/slog"
	"strings"
	"time"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/kernel/ids"
	"github.com/bastionsql/bastionsql/internal/kernel/rbac"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/audit"
)

func (s *Service) runAcceptance(ctx context.Context, env string, capIR *contract.CapabilityIR, cases []AcceptanceCase) AcceptanceReport {
	rep := AcceptanceReport{ExecutedAt: time.Now().UTC(), Passed: true, Cases: make([]AcceptanceCaseResult, 0, len(cases))}
	if capIR.Workflow != nil {
		var err error
		ctx, rep.Dependencies, err = s.pinWorkflowDependencies(ctx, capIR.Workflow, env)
		if err != nil {
			rep.Passed, rep.Error = false, err.Error()
			return rep
		}
	}
	if len(cases) == 0 {
		rep.Passed = false
		rep.Error = "no acceptance cases configured; add at least one case before proposing or activating"
		return rep
	}
	s.policyMu.RLock()
	runner := s.runner
	s.policyMu.RUnlock()
	if runner == nil {
		rep.Passed = false
		for _, c := range cases {
			rep.Cases = append(rep.Cases, AcceptanceCaseResult{Name: c.Name, Error: "AcceptanceChannelRunner not configured"})
		}
		return rep
	}
	for _, c := range cases {
		var oboUser *store.AccountRecord
		if c.OBOUserID != "" {
			oboUser, _ = s.store.GetAccount(ctx, c.OBOUserID)
		}
		dryRun := c.DryRun || capIR.Kind == contract.KindSQLWrite || capIR.Kind == contract.KindHTTPUpstream
		httpStatus, httpPayload, httpErr := runner.InvokeHTTP(ctx, env, capIR, c.Params, c.Fields, oboUser, dryRun)
		httpOK := httpErr == nil && httpStatus >= 200 && httpStatus < 300
		if httpErr == nil && httpPayload != nil {
			if _, hasErr := httpPayload["error"]; hasErr {
				httpOK = false
			}
		}
		httpPass, httpMsg := evaluatePayloadAssertions(c, httpOK, httpPayload)
		if httpErr != nil {
			httpPass, httpMsg = false, httpErr.Error()
		}
		mcpIsErr, mcpPayload, mcpErr := runner.InvokeMCP(ctx, env, capIR, c.Params, c.Fields, oboUser, dryRun)
		mcpOK := mcpErr == nil && !mcpIsErr
		mcpPass, mcpMsg := evaluatePayloadAssertions(c, mcpOK, mcpPayload)
		if mcpErr != nil {
			mcpPass, mcpMsg = false, mcpErr.Error()
		}
		casePass := httpPass && mcpPass
		if !casePass {
			rep.Passed = false
		}
		var errs []string
		if !httpPass {
			errs = append(errs, "http: "+httpMsg)
		}
		if !mcpPass {
			errs = append(errs, "mcp: "+mcpMsg)
		}
		rep.Cases = append(rep.Cases, AcceptanceCaseResult{Name: c.Name, Passed: casePass, HTTPPassed: &httpPass, MCPPassed: &mcpPass, HTTPStatus: httpStatus, HTTPOK: httpOK, MCPOK: mcpOK, Error: strings.Join(errs, "; ")})
	}
	return rep
}

func (s *Service) policyHash() string {
	if p := s.Policy(); p != nil {
		return p.Hash
	}
	return ""
}
func permRank(p contract.FieldPermission) int {
	return map[contract.FieldPermission]int{contract.FieldDenied: 1, contract.FieldMasked: 2, contract.FieldAllowed: 3}[p]
}
func roleRank(role string) int {
	return map[string]int{rbac.RoleDeveloper: 1, rbac.RoleReviewer: 2, rbac.RoleAPIAdmin: 3, rbac.RolePlatformAdmin: 4, rbac.RoleAdmin: 4}[strings.ToLower(strings.TrimSpace(role))]
}
func dedupeStrings(in []string) []string {
	seen, out := make(map[string]bool, len(in)), make([]string, 0, len(in))
	for _, v := range in {
		if v != "" && !seen[v] {
			seen[v], out = true, append(out, v)
		}
	}
	return out
}
func (s *Service) appendAudit(ctx context.Context, actorID, action, resType, resID, summary string, meta map[string]any) {
	metaBytes, _ := json.Marshal(meta)
	_, err := s.store.AppendAudit(ctx, audit.Event{EventID: ids.New("evt_", 16), ActorID: actorID, Action: action, ResourceType: resType, ResourceID: resID, Summary: summary, MetadataJSON: string(metaBytes)})
	if err != nil {
		slog.Error("Append governance audit event", "action", action, "resource", resID, "error", err)
	}
}
func (s *Service) auditPublish(ctx context.Context, actorID, action, resType, resID, summary string, auditMeta map[string]any, evType, apiID, env string, evPayload map[string]any) {
	s.appendAudit(ctx, actorID, action, resType, resID, summary, auditMeta)
	s.publish(ctx, evType, apiID, env, evPayload)
}

// publish emits a domain event for a change whose audit the store already
// wrote inside the change's transaction.
func (s *Service) publish(ctx context.Context, evType, apiID, env string, payload map[string]any) {
	_ = s.store.EventBus().Publish(ctx, store.DomainEvent{Type: evType, APIID: apiID, Environment: env, Payload: payload})
}
func equalRowScope(a, b *contract.AgenticConfig) bool {
	var ra, rb *contract.RowScopeSpec
	if a != nil {
		ra = a.RowScope
	}
	if b != nil {
		rb = b.RowScope
	}
	if ra == nil && rb == nil {
		return true
	}
	if ra == nil || rb == nil {
		return false
	}
	return ra.DepartmentColumn == rb.DepartmentColumn && ra.RegionColumn == rb.RegionColumn
}

func equalUpstream(a, b *contract.UpstreamConfig) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	if a.URL != b.URL || a.Method != b.Method || len(a.Headers) != len(b.Headers) {
		return false
	}
	for k, v := range a.Headers {
		if bv, ok := b.Headers[k]; !ok || bv != v {
			return false
		}
	}
	return true
}
