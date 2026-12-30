package governance

import (
	"context"
	"fmt"
	"strings"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/environment"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/ids"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

func (s *Service) SubmitAccessRequest(ctx context.Context, actor *store.AccountRecord, consumerID, apiID, env string, requestedFields []string, rateLimitPerMin int, reason string) (*store.AccessRequestRecord, error) {
	if err := s.requireAny(ctx, actor, rbac.PermAccessRequest); err != nil {
		return nil, err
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
	def, err := contract.DecodeStored(apiID, rel.DefinitionJSON)
	if err != nil {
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
		rateLimitPerMin = store.DefaultBindingRateLimitPerMin
	} else if rateLimitPerMin > store.MaxRequestedRateLimitPerMin {
		rateLimitPerMin = store.MaxRequestedRateLimitPerMin
	}
	req := store.AccessRequestRecord{
		ID: ids.New("areq_", 16), ConsumerID: consumerID, APIID: apiID, Environment: env,
		RequestedFields: cleanFields, RateLimitPerMin: rateLimitPerMin, Reason: strings.TrimSpace(reason),
		State: store.AccessRequestPending, RequestedBy: actor.ID,
	}
	if err := s.store.CreateAccessRequest(ctx, req); err != nil {
		return nil, err
	}
	// Domain event (access_request.created) is emitted once by sqlstore.CreateAccessRequest.
	s.appendAudit(ctx, actor.ID, "access_request.submitted", "access_request", req.ID, "Consumer access request submitted",
		map[string]any{"consumerId": consumerID, "apiId": apiID, "environment": env, "requestedFields": cleanFields, "rateLimitPerMin": rateLimitPerMin})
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
	if !s.allowSelfApproval && actor.ID == req.RequestedBy {
		return nil, nil, berr.New(berr.CodeForbidden, "Separation of duties violation: requester cannot self-approve this access request")
	}
	norm := strings.ToLower(strings.TrimSpace(decision))
	var nextState string
	switch norm {
	case "", "approve", "approved":
		nextState = store.AccessRequestApproved
	case "reject", "rejected":
		nextState = store.AccessRequestRejected
	default:
		return nil, nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Unsupported access request decision %q", decision))
	}
	return s.store.DecideAccessRequest(ctx, req.ID, nextState, actor.ID, strings.TrimSpace(comment))
}
