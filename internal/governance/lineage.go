package governance

import (
	"context"
	"strings"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/environment"
	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

type DownstreamAPI struct {
	APIID        string             `json:"apiId"`
	ReleaseNo    int                `json:"releaseNo"`
	Owner        string             `json:"owner"`
	Team         string             `json:"team"`
	Match        string             `json:"match"`
	Via          string             `json:"via,omitempty"`
	Applications []ApplicationOwner `json:"applications"`
}
type ApplicationOwner struct {
	ID   string `json:"id"`
	Team string `json:"team"`
}

func (s *Service) DownstreamAPIs(ctx context.Context, dsID, schema, table, column string) ([]DownstreamAPI, error) {
	an := s.analyzer
	ds, _, err := s.store.GetDatasource(ctx, dsID)
	if err != nil {
		return nil, err
	}
	if ds == nil {
		return nil, berr.New(berr.CodeNotFound, "Datasource not found")
	}
	if strings.TrimSpace(table) == "" {
		return nil, berr.New(berr.CodeValidationFailed, "Select a table")
	}
	releases, err := s.store.ListActiveReleases(ctx)
	if err != nil {
		return nil, err
	}
	apis, err := s.store.ListAPIs(ctx)
	if err != nil {
		return nil, err
	}
	owners := map[string]store.APIRecord{}
	for _, a := range apis {
		owners[a.ID] = a
	}
	apps, err := s.store.ListConsumers(ctx)
	if err != nil {
		return nil, err
	}
	teams := map[string]string{}
	for _, a := range apps {
		teams[a.ID] = a.Team
	}
	env := environment.Default(ds.Environment)
	grants, err := s.store.ListBindings(ctx, store.BindingFilter{Environment: env})
	if err != nil {
		return nil, err
	}
	consumers := map[string][]ApplicationOwner{}
	now := time.Now()
	for _, g := range grants {
		if g.ActiveAt(now) {
			consumers[g.APIID] = append(consumers[g.APIID], ApplicationOwner{g.ConsumerID, teams[g.ConsumerID]})
		}
	}
	out := []DownstreamAPI{}
	affected := map[string]bool{}
	add := func(rel store.ReleaseRecord, match, via string) {
		a := owners[rel.APIID]
		out = append(out, DownstreamAPI{rel.APIID, rel.ReleaseNo, a.OwnerID, a.OwnerTeam, match, via, consumers[rel.APIID]})
		affected[rel.APIID] = true
	}
	flows := map[string]*contract.WorkflowConfig{}
	for _, rel := range releases {
		if rel.Environment != env {
			continue
		}
		def, err := contract.DecodeStored(rel.APIID, rel.DefinitionJSON)
		if err != nil {
			return nil, err
		}
		if def.API.Workflow != nil {
			flows[rel.APIID] = def.API.Workflow
		}
		if def.API.DataSource != dsID {
			continue
		}
		analysis := an.Analyze(def.SQL, ds.Dialect)
		status := analysis.ColumnDependency(schema, table, column)
		if status == "" && column != "" && analysis.ColumnDependency(schema, table, "") == "table" && usesPolicyColumn(def.API, column) {
			status = "policy"
		}
		if status != "" {
			add(rel, status, "")
		}
	}
	for _, rel := range releases {
		if flow := flows[rel.APIID]; rel.Environment == env && flow != nil {
			for _, step := range flow.Steps {
				if affected[step.APIID] {
					add(rel, "workflow", step.APIID)
					break
				}
			}
		}
	}
	return out, nil
}

func usesPolicyColumn(meta contract.APIMeta, column string) bool {
	if a := meta.Agentic; a != nil && a.OBOEnabled && a.RowScope != nil {
		if strings.EqualFold(column, a.RowScope.DepartmentColumn) || strings.EqualFold(column, a.RowScope.RegionColumn) {
			return true
		}
	}
	if p := meta.Pagination; p != nil && strings.EqualFold(p.Mode, "keyset") {
		for _, order := range p.OrderBy {
			if strings.EqualFold(column, order.Column) {
				return true
			}
		}
		for _, k := range p.KeyColumns {
			if strings.EqualFold(strings.TrimSpace(k), column) {
				return true
			}
		}
	}
	return false
}
