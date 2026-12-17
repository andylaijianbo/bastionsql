package governance

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/kernel/environment"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/rbac"
	"github.com/bastionsql/bastionsql/internal/store"
)

// Only deployment configuration is supplied by the caller. SQL, fields, parameters
// and the upstream method come from the immutable release.
type PromotionRequest struct {
	SourceEnvironment string `json:"sourceEnvironment"`
	ReleaseNo         int    `json:"releaseNo"`
	BaseReleaseNo     *int   `json:"baseReleaseNo"`
	TargetDataSource  string `json:"targetDataSource,omitempty"`
	TargetUpstream    *struct {
		URL     string            `json:"url"`
		Headers map[string]string `json:"headers,omitempty"`
	} `json:"targetUpstream,omitempty"`
}

func (s *Service) PromoteToProduction(ctx context.Context, actor *store.AccountRecord, apiID string, req PromotionRequest) (*store.CandidateRecord, *CandidateRiskBundle, error) {
	return s.preparePromotion(ctx, actor, apiID, req, "", nil)
}

func (s *Service) preparePromotion(ctx context.Context, actor *store.AccountRecord, apiID string, req PromotionRequest, batchID string, mappings map[string]string) (*store.CandidateRecord, *CandidateRiskBundle, error) {
	if !s.HasPermission(ctx, actor, rbac.PermAPIPropose) {
		return nil, nil, berr.New(berr.CodeForbidden, "api:propose permission required")
	}
	env := environment.Normalize(req.SourceEnvironment)
	if (env != environment.Dev && env != environment.Test) || req.ReleaseNo < 1 || req.BaseReleaseNo == nil || *req.BaseReleaseNo < 0 {
		return nil, nil, berr.New(berr.CodeValidationFailed, "A dev or test release and the reviewed production base release number are required")
	}
	rel, err := s.store.GetReleaseVersion(ctx, apiID, env, req.ReleaseNo)
	if err != nil {
		return nil, nil, err
	}
	if rel == nil {
		return nil, nil, berr.New(berr.CodeNotFound, "Source release not found")
	}
	var def contract.APIDefinition
	if err := json.Unmarshal(rel.DefinitionJSON, &def); err != nil {
		return nil, nil, err
	}
	source := &PromotionSource{Environment: env, ReleaseNo: rel.ReleaseNo, DefinitionHash: rel.DefinitionHash, DataSource: def.API.DataSource}
	if def.API.Kind == contract.KindWorkflow {
		if req.TargetDataSource != "" || req.TargetUpstream != nil {
			return nil, nil, berr.New(berr.CodeValidationFailed, "Workflow steps resolve published APIs in production")
		}
	} else if def.API.Kind == contract.KindHTTPUpstream {
		if req.TargetUpstream == nil || strings.TrimSpace(req.TargetUpstream.URL) == "" || def.API.Upstream == nil || req.TargetDataSource != "" {
			return nil, nil, berr.New(berr.CodeValidationFailed, "A production upstream URL is required")
		}
		def.API.Upstream.URL = strings.TrimSpace(req.TargetUpstream.URL)
		def.API.Upstream.Headers = req.TargetUpstream.Headers
		def.API.DataSource = ""
	} else {
		if req.TargetDataSource == "" {
			req.TargetDataSource = mappings[def.API.DataSource]
		}
		if req.TargetDataSource == "" || req.TargetUpstream != nil {
			return nil, nil, berr.New(berr.CodeValidationFailed, "A production SQL datasource is required")
		}
		ds, _, err := s.store.GetDatasource(ctx, req.TargetDataSource)
		if err != nil {
			return nil, nil, err
		}
		if ds == nil || environment.Default(ds.Environment) != environment.Prod || strings.HasPrefix(ds.Dialect, "http") {
			return nil, nil, berr.New(berr.CodeValidationFailed, "Select a SQL datasource in production")
		}
		def.API.DataSource = ds.ID
		source.TargetDataSource = ds.ID
	}
	return s.propose(ctx, actor, ViaHTTP, apiID, environment.Prod, def, nil, source, req.BaseReleaseNo, batchID)
}
