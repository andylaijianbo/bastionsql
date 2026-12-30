package governance

import (
	"context"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/environment"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/ids"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

const (
	// grantActivityWindowDays is how far back a grant must have been used
	// before the review flags it inactive.
	grantActivityWindowDays = 30
	// GrantExpiryNoticeDays is how close to expiry a grant is flagged
	// "expiring" and its owner is notified. The web client mirrors it.
	GrantExpiryNoticeDays = 30
)

type GrantAssessment struct {
	Binding         store.AccessBindingRecord `json:"binding"`
	Fingerprint     string                    `json:"fingerprint"`
	Team            string                    `json:"team"`
	Flags           []string                  `json:"flags"`
	SensitiveFields []string                  `json:"sensitiveFields"`
	LastUsed        *time.Time                `json:"lastUsed,omitempty"`
	Review          *store.GrantReview        `json:"review,omitempty"`
}

func (s *Service) GrantAssessments(ctx context.Context, env string) ([]GrantAssessment, error) {
	if !environment.Valid(env) {
		return nil, berr.New(berr.CodeValidationFailed, "A valid environment is required")
	}
	bindings, err := s.store.ListBindings(ctx, store.BindingFilter{Environment: env})
	if err != nil {
		return nil, err
	}
	// Only activity within the grant-review window is needed to mark idle grants.
	activity, err := s.store.LastBindingActivity(ctx, env, time.Now().UTC().AddDate(0, 0, -grantActivityWindowDays))
	if err != nil {
		return nil, err
	}
	reviews, err := s.store.LatestGrantReviews(ctx, env)
	if err != nil {
		return nil, err
	}
	apps, err := s.store.ListConsumers(ctx)
	if err != nil {
		return nil, err
	}
	teams := map[string]string{}
	for _, app := range apps {
		teams[app.ID] = app.Team
	}
	releases, err := s.store.ListActiveReleases(ctx)
	if err != nil {
		return nil, err
	}
	contracts := map[string]*contract.CapabilityIR{}
	versions := map[string]int{}
	for _, r := range releases {
		if r.Environment != env {
			continue
		}
		_, contracts[r.APIID], err = contract.CompileStored(r.APIID, r.DefinitionJSON)
		if err != nil {
			return nil, err
		}
		versions[r.APIID] = r.ReleaseNo
	}
	now := time.Now().UTC()
	cutoff := now.AddDate(0, 0, -grantActivityWindowDays)
	incomplete, err := s.store.InvocationWindowIncomplete(ctx, env, cutoff, now)
	if err != nil {
		return nil, err
	}
	incomplete = incomplete || (s.retentionDays > 0 && s.retentionDays < grantActivityWindowDays)
	out := []GrantAssessment{}
	for _, b := range bindings {
		if !b.ActiveAt(now) {
			continue
		}
		a := GrantAssessment{Binding: b, Fingerprint: store.GrantFingerprint(b, versions[b.APIID]), Team: teams[b.ConsumerID], Flags: []string{}, SensitiveFields: []string{}}
		if grantExpiring(b, now) {
			a.Flags = append(a.Flags, "expiring")
		}
		since := b.CreatedAt
		if last, ok := activity[b.ID]; ok {
			a.LastUsed = &last
			since = last
		}
		if incomplete {
			a.Flags = append(a.Flags, "incomplete")
		} else if !since.After(cutoff) {
			a.Flags = append(a.Flags, "inactive")
		}
		for _, f := range contract.ProjectEffectiveFields(contracts[b.APIID], env, b.AllowedFields, b.RateLimitPerMin).EffectiveFields {
			if f.Sensitive || f.Permission == contract.FieldMasked {
				a.SensitiveFields = append(a.SensitiveFields, f.Name)
			}
		}
		if len(a.SensitiveFields) > 0 {
			a.Flags = append(a.Flags, "sensitive")
		}
		if r, ok := reviews[b.ID]; ok {
			a.Review = &r
		}
		out = append(out, a)
	}
	return out, nil
}

type GrantReviewRequest struct {
	Environment string `json:"environment"`
	Decision    string `json:"decision"`
	Note        string `json:"note"`
	Grants      []struct {
		ID          string `json:"id"`
		Fingerprint string `json:"fingerprint"`
	} `json:"grants"`
}

func (s *Service) ReviewGrants(ctx context.Context, actor *store.AccountRecord, req GrantReviewRequest) error {
	if err := s.requireAny(ctx, actor, rbac.PermConsumerManage); err != nil {
		return err
	}
	req.Note = strings.TrimSpace(req.Note)
	validDecision := req.Decision == store.GrantRetain || req.Decision == store.GrantRevoke || req.Decision == store.GrantRemind
	if !validDecision || len(req.Grants) == 0 || len(req.Grants) > 100 || len(req.Note) > 1200 || (req.Decision != store.GrantRetain && req.Note == "") {
		return berr.New(berr.CodeValidationFailed, "Select 1–100 grants, a decision, and a reason for revocation or reminder")
	}
	if !environment.Valid(req.Environment) {
		return berr.New(berr.CodeValidationFailed, "A valid environment is required")
	}
	bs, err := s.store.ListBindings(ctx, store.BindingFilter{Environment: req.Environment})
	if err != nil {
		return err
	}
	byID := map[string]store.AccessBindingRecord{}
	for _, b := range bs {
		byID[b.ID] = b
	}
	sort.Slice(req.Grants, func(i, j int) bool { return req.Grants[i].ID < req.Grants[j].ID })
	var reviews []store.GrantReview
	var notices []store.GrantNotice
	for _, g := range req.Grants {
		b, ok := byID[g.ID]
		if !ok {
			return berr.New(berr.CodeValidationFailed, "Unknown or duplicate grant: "+g.ID)
		}
		delete(byID, g.ID)
		r := store.GrantReview{ID: ids.New("review_", 16), BindingID: g.ID, Fingerprint: g.Fingerprint, Actor: actor.ID, Decision: req.Decision, Note: req.Note}
		reviews = append(reviews, r)
		if req.Decision != store.GrantRetain {
			notices = append(notices, store.GrantNotice{ID: r.ID, BindingID: g.ID, ConsumerID: b.ConsumerID, APIID: b.APIID, Environment: b.Environment, Actor: actor.ID, Message: req.Note})
		}
	}
	return s.store.SaveGrantReviews(ctx, reviews, notices)
}

func (s *Service) NotifyExpiringGrants(ctx context.Context, now time.Time) error {
	grants, err := s.store.ListBindings(ctx, store.BindingFilter{})
	if err != nil {
		return err
	}
	for _, b := range grants {
		if !b.ActiveAt(now) || b.ExpiresAt == nil || !b.ExpiresAt.After(now) {
			continue
		}
		windowDays := expiryReminderWindow(b, now)
		if windowDays == 0 {
			continue
		}
		expiry := b.ExpiresAt.UTC().Format(time.RFC3339Nano)
		id := "expiry_" + hash.SHA256Hex([]byte(b.ID+"|"+expiry+"|"+strconv.Itoa(windowDays)))
		created, err := s.store.CreateGrantNotice(ctx, store.GrantNotice{ID: id, BindingID: b.ID, ConsumerID: b.ConsumerID, APIID: b.APIID, Environment: b.Environment, Message: expiry, Actor: "system"})
		if err != nil {
			return err
		}
		if created {
			s.publish(ctx, "grant.expiring", b.APIID, b.Environment, map[string]any{
				"bindingId": b.ID, "consumerId": b.ConsumerID, "expiresAt": expiry, "windowDays": windowDays,
			})
		}
	}
	return nil
}

// grantExpiring reports whether the grant expires within the notice window.
func grantExpiring(b store.AccessBindingRecord, now time.Time) bool {
	return b.ExpiresAt != nil && !b.ExpiresAt.After(now.AddDate(0, 0, GrantExpiryNoticeDays))
}

// expiryReminderWindow returns the tightest reminder window (30, 7 or 1 day)
// the grant has entered, or 0 when no reminder is due. One notice is created
// per window, so a daily run delivers each reminder exactly once.
func expiryReminderWindow(b store.AccessBindingRecord, now time.Time) int {
	if b.ExpiresAt == nil || !b.ExpiresAt.After(now) {
		return 0
	}
	for _, days := range []int{1, 7, 30} {
		if !b.ExpiresAt.After(now.AddDate(0, 0, days)) {
			return days
		}
	}
	return 0
}
