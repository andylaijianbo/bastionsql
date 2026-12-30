package governance

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

type BatchPromotionRequest struct {
	ID                 string            `json:"id"`
	Name               string            `json:"name"`
	DatasourceMappings map[string]string `json:"datasourceMappings"`
	Items              []struct {
		APIID string `json:"apiId"`
		PromotionRequest
	} `json:"items"`
}

var batchIDPattern = regexp.MustCompile("^[A-Za-z0-9_-]{1,80}$")

// ReleaseBatches lists batches (one when id is set) with each item's source
// release and acceptance outcome taken from its candidate risk bundle.
func (s *Service) ReleaseBatches(ctx context.Context, id string) ([]store.ReleaseBatch, error) {
	batches, err := s.store.ReleaseBatches(ctx, id)
	if err != nil {
		return nil, err
	}
	for i := range batches {
		for j := range batches[i].Items {
			it := &batches[i].Items[j]
			var risk CandidateRiskBundle
			if err := json.Unmarshal(it.RiskJSON, &risk); err != nil {
				return nil, err
			}
			if src := risk.Source; src != nil {
				it.SourceEnvironment, it.ReleaseNo, it.SourceDatasource, it.TargetDatasource = src.Environment, src.ReleaseNo, src.DataSource, src.TargetDataSource
			}
			if acc := risk.Acceptance; acc != nil {
				it.Passed, it.Failure = acc.Passed, acc.Error
				if k := slices.IndexFunc(acc.Cases, func(c AcceptanceCaseResult) bool { return !c.Passed }); k >= 0 {
					it.Failure = fmt.Sprintf("%s: %s", acc.Cases[k].Name, acc.Cases[k].Error)
				}
			}
		}
	}
	return batches, nil
}

// releaseBatch loads exactly one batch.
func (s *Service) releaseBatch(ctx context.Context, id string) (*store.ReleaseBatch, error) {
	batches, err := s.ReleaseBatches(ctx, id)
	if err != nil {
		return nil, err
	}
	if len(batches) != 1 {
		return nil, berr.New(berr.CodeNotFound, "Release batch not found")
	}
	return &batches[0], nil
}

func (s *Service) matchingBatch(ctx context.Context, id, actor, fingerprint string) (*store.ReleaseBatch, error) {
	items, err := s.ReleaseBatches(ctx, id)
	if err != nil || len(items) == 0 {
		return nil, err
	}
	if items[0].Creator != actor || items[0].RequestHash != fingerprint {
		return nil, berr.New(berr.CodeValidationFailed, "This batch ID already belongs to a different request")
	}
	return &items[0], nil
}

func (s *Service) CreateBatch(ctx context.Context, actor *store.AccountRecord, req BatchPromotionRequest) (*store.ReleaseBatch, error) {
	if err := s.requireAny(ctx, actor, rbac.PermAPIPropose); err != nil {
		return nil, err
	}
	req.Name = strings.TrimSpace(req.Name)
	if !batchIDPattern.MatchString(req.ID) || req.Name == "" || len(req.Name) > 160 || len(req.Items) < 2 || len(req.Items) > 50 {
		return nil, berr.New(berr.CodeValidationFailed, "Provide a batch ID, name and 2–50 distinct APIs")
	}
	fingerprint, err := hash.DefinitionHash(req)
	if err != nil {
		return nil, err
	}
	if prior, err := s.matchingBatch(ctx, req.ID, actor.ID, fingerprint); err != nil || prior != nil {
		return prior, err
	}
	seen := map[string]bool{}
	candidates := make([]store.CandidateRecord, 0, len(req.Items))
	risks := make([]*CandidateRiskBundle, 0, len(req.Items))
	for _, item := range req.Items {
		if item.APIID == "" || seen[item.APIID] {
			return nil, berr.New(berr.CodeValidationFailed, "Duplicate or missing API ID: "+item.APIID)
		}
		seen[item.APIID] = true
		c, risk, err := s.preparePromotion(ctx, actor, item.APIID, item.PromotionRequest, req.ID, req.DatasourceMappings)
		if err != nil {
			return nil, batchItemError(item.APIID, err)
		}
		candidates = append(candidates, *c)
		risks = append(risks, risk)
	}
	checkCtx := store.WithAcceptanceReleases(ctx, candidates)
	for i := range candidates {
		if _, err := s.checkFrozenCandidate(checkCtx, &candidates[i], risks[i]); err != nil {
			return nil, batchItemError(candidates[i].APIID, err)
		}
	}
	b := store.ReleaseBatch{ID: req.ID, Name: req.Name, Creator: actor.ID, RequestHash: fingerprint}
	if err := s.store.CreateReleaseBatch(ctx, b, candidates); err != nil {
		if existing, lookupErr := s.matchingBatch(ctx, req.ID, actor.ID, fingerprint); lookupErr != nil || existing != nil {
			return existing, lookupErr
		}
		return nil, err
	}
	for _, c := range candidates {
		s.publish(ctx, "candidate.proposed", c.APIID, c.Environment, map[string]any{"batchId": b.ID, "candidateId": c.ID})
	}
	return s.matchingBatch(ctx, req.ID, actor.ID, fingerprint)
}

// batchItemError prefixes the failing API so a batch error names its item,
// keeping the original code, remediation, details and cause.
func batchItemError(apiID string, err error) error {
	be, ok := berr.AsBastionError(err)
	if !ok {
		return fmt.Errorf("%s: %w", apiID, err)
	}
	details := maps.Clone(be.Details)
	if details == nil {
		details = map[string]any{}
	}
	details["apiId"] = apiID
	out := *be
	out.Message, out.Details, out.Cause = apiID+": "+be.Message, details, err
	return &out
}

func (s *Service) ActivateBatch(ctx context.Context, actor *store.AccountRecord, id string) (*store.ReleaseBatch, error) {
	if err := s.requireAny(ctx, actor, rbac.PermAPIActivate); err != nil {
		return nil, err
	}
	bp, err := s.releaseBatch(ctx, id)
	if err != nil {
		return nil, err
	}
	b := *bp
	allActive := true
	for _, item := range b.Items {
		if item.State != store.CandidateActivated {
			allActive = false
			break
		}
	}
	if allActive {
		return &b, nil
	}
	candidates := make([]store.CandidateRecord, 0, len(b.Items))
	for _, item := range b.Items {
		c, err := s.validatedCandidate(ctx, actor, ViaHTTP, item.CandidateID, b.ID)
		if err != nil {
			return nil, batchItemError(item.APIID, err)
		}
		candidates = append(candidates, *c)
	}
	if err := s.store.ActivateCandidates(ctx, candidates, actor.ID, b.ID); err != nil {
		return nil, err
	}
	for _, c := range candidates {
		s.publish(ctx, "candidate.activated", c.APIID, c.Environment, map[string]any{"batchId": b.ID, "candidateId": c.ID})
	}
	return s.releaseBatch(ctx, id)
}
