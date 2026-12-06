package bundle

import (
	"context"
	"encoding/json"
	"time"

	"github.com/bastionsql/bastionsql/internal/kernel/hash"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/audit"
)

// RedactedDatasource captures non-secret datasource metadata in portable bundles.
type RedactedDatasource struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Dialect     string `json:"dialect"`
	Environment string `json:"environment"`
	Status      string `json:"status"`
	OwnerTeam   string `json:"ownerTeam,omitempty"`
}

// SnapshotBundle represents a portable JSON/YAML snapshot of BastionSQL Control Plane entities.
// Secrets and raw credential tokens are never included in exported bundles.
type SnapshotBundle struct {
	Version     string                      `json:"version"`
	ExportedAt  time.Time                   `json:"exportedAt"`
	Datasources []RedactedDatasource        `json:"datasources"`
	APIs        []store.APIRecord           `json:"apis"`
	Releases    []store.ReleaseRecord       `json:"releases"`
	Consumers   []store.ConsumerRecord      `json:"consumers"`
	Bindings    []store.AccessBindingRecord `json:"bindings"`
}

// ImportSummary reports applied counts from Import.
type ImportSummary struct {
	OK                bool `json:"ok"`
	ImportedAPIs      int  `json:"importedApis"`
	ImportedReleases  int  `json:"importedReleases"`
	ImportedConsumers int  `json:"importedConsumers"`
	ImportedBindings  int  `json:"importedBindings"`
}

// Export builds a redacted portable SnapshotBundle from Store.
func Export(ctx context.Context, st store.Store) (*SnapshotBundle, error) {
	dss, err := st.ListDatasources(ctx)
	if err != nil {
		return nil, err
	}
	redacted := make([]RedactedDatasource, 0, len(dss))
	for _, d := range dss {
		redacted = append(redacted, RedactedDatasource{
			ID:          d.ID,
			Name:        d.Name,
			Dialect:     d.Dialect,
			Environment: d.Environment,
			Status:      d.Status,
			OwnerTeam:   d.OwnerTeam,
		})
	}

	apis, err := st.ListAPIs(ctx)
	if err != nil {
		return nil, err
	}
	releases, err := st.ListActiveReleases(ctx)
	if err != nil {
		return nil, err
	}
	consumers, err := st.ListConsumers(ctx)
	if err != nil {
		return nil, err
	}
	bindings, err := st.ListBindings(ctx, store.BindingFilter{})
	if err != nil {
		return nil, err
	}

	return &SnapshotBundle{
		Version:     "bastionsql/v1",
		ExportedAt:  time.Now().UTC(),
		Datasources: redacted,
		APIs:        apis,
		Releases:    releases,
		Consumers:   consumers,
		Bindings:    bindings,
	}, nil
}

// Import restores APIs, active releases, consumers, and bindings idempotently into Store.
func Import(ctx context.Context, st store.Store, actorID string, b *SnapshotBundle) (*ImportSummary, error) {
	summary := &ImportSummary{OK: true}
	for _, api := range b.APIs {
		if err := st.UpsertAPI(ctx, api); err != nil {
			return nil, err
		}
		summary.ImportedAPIs++
	}
	for _, rel := range b.Releases {
		existing, err := st.GetReleaseVersion(ctx, rel.APIID, rel.Environment, rel.ReleaseNo)
		if err != nil {
			return nil, err
		}
		if existing == nil {
			if rel.DefinitionHash == "" && len(rel.DefinitionJSON) > 0 {
				var anyObj any
				if json.Unmarshal(rel.DefinitionJSON, &anyObj) == nil {
					if h, hErr := hash.DefinitionHash(anyObj); hErr == nil {
						rel.DefinitionHash = h
					}
				}
			}
			if rel.CreatedBy == "" {
				rel.CreatedBy = actorID
			}
			if err := st.CreateRelease(ctx, rel); err != nil {
				return nil, err
			}
			summary.ImportedReleases++
		}
	}
	for _, c := range b.Consumers {
		if err := st.UpsertConsumer(ctx, c); err != nil {
			return nil, err
		}
		summary.ImportedConsumers++
	}
	for _, bind := range b.Bindings {
		if err := st.UpsertBinding(ctx, bind); err != nil {
			return nil, err
		}
		summary.ImportedBindings++
	}

	metaBytes, _ := json.Marshal(summary)
	_, _ = st.AppendAudit(ctx, audit.Event{
		ActorID:      actorID,
		Action:       "snapshot.imported",
		ResourceType: "snapshot",
		ResourceID:   b.Version,
		Summary:      "Portable snapshot imported",
		MetadataJSON: string(metaBytes),
	})
	_ = st.EventBus().Publish(ctx, store.DomainEvent{
		Type:    "snapshot.imported",
		Payload: map[string]any{"importedApis": summary.ImportedAPIs},
	})
	return summary, nil
}
