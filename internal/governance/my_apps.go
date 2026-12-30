package governance

import (
	"context"
	"errors"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/environment"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/ids"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

type ApplicationAccess struct {
	Notices  []store.GrantNotice         `json:"notices"`
	ID       string                      `json:"id"`
	Name     string                      `json:"name"`
	Team     string                      `json:"team"`
	Status   string                      `json:"status"`
	Bindings []store.AccessBindingRecord `json:"bindings"`
	Requests []store.AccessRequestRecord `json:"requests"`
}

func ownsApplication(actor *store.AccountRecord, consumer store.ConsumerRecord, manage bool) bool {
	return manage || (actor.Team != "" && actor.Team == consumer.Team)
}

func (s *Service) MyApplications(ctx context.Context, actor *store.AccountRecord, env string) ([]ApplicationAccess, error) {
	manage := s.HasPermission(ctx, actor, rbac.PermConsumerManage)
	if err := s.requireAny(ctx, actor, rbac.PermConsumerManage, rbac.PermAccessRequest, rbac.PermAPIEdit, rbac.PermAPIApprove); err != nil {
		return nil, err
	}
	env = environment.Normalize(env)
	if !environment.Valid(env) {
		return nil, berr.New(berr.CodeValidationFailed, "A valid environment is required")
	}
	consumers, err := s.store.ListConsumers(ctx)
	if err != nil {
		return nil, err
	}
	indices := make(map[string]int)
	out := []ApplicationAccess{}
	for _, c := range consumers {
		if ownsApplication(actor, c, manage) {
			indices[c.ID] = len(out)
			out = append(out, ApplicationAccess{ID: c.ID, Name: c.Name, Team: c.Team, Status: c.Status, Bindings: []store.AccessBindingRecord{}, Requests: []store.AccessRequestRecord{}})
		}
	}
	if len(out) == 0 {
		return out, nil
	}
	bindings, err := s.store.ListBindings(ctx, store.BindingFilter{Environment: env})
	if err != nil {
		return nil, err
	}
	for _, b := range bindings {
		if i, ok := indices[b.ConsumerID]; ok && b.RevokedAt == nil {
			out[i].Bindings = append(out[i].Bindings, b)
		}
	}
	reqs, err := s.store.ListAccessRequests(ctx, store.AccessRequestPending)
	if err != nil {
		return nil, err
	}
	for _, req := range reqs {
		if i, ok := indices[req.ConsumerID]; ok && req.Environment == env {
			out[i].Requests = append(out[i].Requests, req)
		}
	}
	if len(out) > 0 {
		cids := make([]string, len(out))
		for i := range out {
			cids[i] = out[i].ID
		}
		byConsumer, nErr := s.store.GrantNoticesByConsumers(ctx, cids, env)
		if nErr != nil {
			return nil, nErr
		}
		for i := range out {
			out[i].Notices = byConsumer[out[i].ID]
		}
	}
	return out, nil
}

func (s *Service) RequestRenewal(ctx context.Context, actor *store.AccountRecord, consumerID, apiID, env string, expires time.Time) (*store.AccessRequestRecord, error) {
	// access:request is human-only, so HasPermission already enforces CanRequestAccess.
	if err := s.requireAny(ctx, actor, rbac.PermAccessRequest); err != nil {
		return nil, err
	}
	env = environment.Normalize(env)
	if !environment.Valid(env) || !expires.After(time.Now()) {
		return nil, berr.New(berr.CodeValidationFailed, "Choose a future expiry and a valid environment")
	}
	c, err := s.store.GetConsumer(ctx, consumerID)
	if err != nil {
		return nil, err
	}
	if c == nil || !ownsApplication(actor, *c, s.HasPermission(ctx, actor, rbac.PermConsumerManage)) {
		return nil, berr.New(berr.CodeNotFound, "Application not found")
	}
	if !c.IsActive() {
		return nil, berr.New(berr.CodeValidationFailed, "Application is disabled")
	}
	b, err := s.store.GetBinding(ctx, consumerID, apiID, env)
	if err != nil {
		return nil, err
	}
	if b == nil || b.ExpiresAt == nil || !expires.After(*b.ExpiresAt) {
		return nil, berr.New(berr.CodeValidationFailed, "Choose an expiry later than the current grant expiry")
	}
	req := store.AccessRequestRecord{ID: ids.New("areq_", 16), ConsumerID: c.ID, APIID: apiID, Environment: env, State: store.AccessRequestPending,
		RequestedBy: actor.ID, RequestedFields: b.AllowedFields, RateLimitPerMin: b.RateLimitPerMin, BindingID: b.ID, RequestedExpiresAt: &expires}
	if err := s.store.CreateAccessRequest(ctx, req); err != nil {
		if errors.Is(err, store.ErrRenewalPending) {
			return nil, berr.New(berr.CodeValidationFailed, "A renewal is already pending for this grant")
		}
		return nil, err
	}
	// Domain event (access_request.created) is emitted once by sqlstore.CreateAccessRequest.
	s.appendAudit(ctx, actor.ID, "access_request.submitted", "access_request", req.ID, "Access renewal requested", map[string]any{"bindingId": b.ID, "expiresAt": expires})
	return s.store.GetAccessRequest(ctx, req.ID)
}
