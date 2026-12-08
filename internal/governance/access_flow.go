package governance

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/kernel/environment"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/ids"
	"github.com/bastionsql/bastionsql/internal/kernel/rbac"
	"github.com/bastionsql/bastionsql/internal/store"
)

func (s *Service) SubmitAccessRequest(ctx context.Context, actor *store.AccountRecord, consumerID, apiID, env string, requestedFields []string, rateLimitPerMin int, reason string) (*store.AccessRequestRecord, error) {
	if !s.HasPermission(ctx, actor, rbac.PermAccessRequest) {
		return nil, berr.New(berr.CodeForbidden, "access:request permission is required to submit access requests")
	}
	consumerID, apiID = strings.TrimSpace(consumerID), strings.TrimSpace(apiID)
	if consumerID == "" || apiID == "" {
		return nil, berr.New(berr.CodeValidationFailed, "consumerId and apiId are required")
	}
	env = environment.Default(env)
	cons, err := s.store.GetConsumer(ctx, consumerID)
	if err != nil {
		return nil, err
	}
	if cons == nil {
		return nil, berr.New(berr.CodeNotFound, fmt.Sprintf("Consumer %q not found", consumerID))
	}
	rel, err := s.store.GetActiveRelease(ctx, apiID, env)
	if err != nil {
		return nil, err
	}
	if rel == nil {
		return nil, berr.New(berr.CodeNotFound, fmt.Sprintf("No active release for API %q in environment %q", apiID, env))
	}
	var def contract.APIDefinition
	if err := json.Unmarshal(rel.DefinitionJSON, &def); err != nil {
		return nil, err
	}
	fieldByLower := make(map[string]contract.FieldDef, len(def.Fields))
	for _, f := range def.Fields {
		fieldByLower[strings.ToLower(f.Name)] = f
	}
	var cleanFields []string
	seenFields := make(map[string]bool, len(requestedFields))
	for _, rf := range requestedFields {
		trimmed := strings.TrimSpace(rf)
		if trimmed == "" {
			continue
		}
		lower := strings.ToLower(trimmed)
		if len(fieldByLower) > 0 {
			f, ok := fieldByLower[lower]
			if !ok {
				return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Requested field %q is not defined on API %q", trimmed, apiID))
			}
			if f.Permission == contract.FieldDenied {
				return nil, berr.New(berr.CodeFieldDenied, fmt.Sprintf("Field %q is permanently Denied by API contract", f.Name))
			}
			trimmed = f.Name
		}
		if !seenFields[trimmed] {
			seenFields[trimmed] = true
			cleanFields = append(cleanFields, trimmed)
		}
	}
	if rateLimitPerMin <= 0 {
		rateLimitPerMin = 120
	} else if rateLimitPerMin > 10000 {
		rateLimitPerMin = 10000
	}
	req := store.AccessRequestRecord{
		ID: ids.New("areq_", 16), ConsumerID: consumerID, APIID: apiID, Environment: env,
		RequestedFields: cleanFields, RateLimitPerMin: rateLimitPerMin, Reason: strings.TrimSpace(reason),
		State: "PENDING", RequestedBy: actor.ID,
	}
	if err := s.store.CreateAccessRequest(ctx, req); err != nil {
		return nil, err
	}
	s.auditPublish(ctx, actor.ID, "access_request.submitted", "access_request", req.ID, "Consumer access request submitted",
		map[string]any{"consumerId": consumerID, "apiId": apiID, "environment": env, "requestedFields": cleanFields, "rateLimitPerMin": rateLimitPerMin},
		"access_request.submitted", apiID, env, map[string]any{"requestId": req.ID, "consumerId": consumerID})
	return s.store.GetAccessRequest(ctx, req.ID)
}

func (s *Service) ReviewAccessRequest(ctx context.Context, actor *store.AccountRecord, via, reqID, decision, comment string) (*store.AccessRequestRecord, *store.AccessBindingRecord, error) {
	if err := requireHumanLifecycle(via, "review access requests", s.HasPermission(ctx, actor, rbac.PermAPIApprove), "api:approve permission is required to review access requests"); err != nil {
		return nil, nil, err
	}
	req, err := s.store.GetAccessRequest(ctx, reqID)
	if err != nil {
		return nil, nil, err
	}
	if req == nil {
		return nil, nil, berr.New(berr.CodeNotFound, fmt.Sprintf("Access request %q not found", reqID))
	}
	if req.State != "PENDING" {
		return nil, nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Access request %q in state %q has already been reviewed", reqID, req.State))
	}
	if !s.allowSelfApproval && actor.ID == req.RequestedBy {
		return nil, nil, berr.New(berr.CodeForbidden, "Separation of duties violation: requester cannot self-approve this access request")
	}
	norm := strings.ToLower(strings.TrimSpace(decision))
	var nextState, evType string
	switch norm {
	case "", "approve", "approved":
		nextState, evType = "APPROVED", "access_request.approved"
	case "reject", "rejected":
		nextState, evType = "REJECTED", "access_request.rejected"
	default:
		return nil, nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Unsupported access request decision %q", decision))
	}
	var binding *store.AccessBindingRecord
	var bindingID string
	if nextState == "APPROVED" {
		b := store.AccessBindingRecord{
			ID: ids.New("bind_", 16), ConsumerID: req.ConsumerID, APIID: req.APIID, Environment: req.Environment,
			AllowedFields: req.RequestedFields, RateLimitPerMin: req.RateLimitPerMin, ApprovedBy: actor.ID,
		}
		if err := s.store.UpsertBinding(ctx, b); err != nil {
			return nil, nil, err
		}
		bindingID = b.ID
		binding, _ = s.store.GetBinding(ctx, req.ConsumerID, req.APIID, req.Environment)
	}
	if err := s.store.ReviewAccessRequest(ctx, req.ID, nextState, actor.ID, strings.TrimSpace(comment), bindingID); err != nil {
		return nil, nil, err
	}
	s.auditPublish(ctx, actor.ID, evType, "access_request", req.ID, "Consumer access request "+strings.ToLower(nextState),
		map[string]any{"consumerId": req.ConsumerID, "apiId": req.APIID, "environment": req.Environment, "bindingId": bindingID, "comment": comment},
		evType, req.APIID, req.Environment, map[string]any{"requestId": req.ID, "state": nextState, "bindingId": bindingID})
	updated, err := s.store.GetAccessRequest(ctx, req.ID)
	return updated, binding, err
}
