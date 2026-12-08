package bundle

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/netip"
	"regexp"
	"strings"
	"time"

	"github.com/bastionsql/bastionsql/internal/contract"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/hash"
	"github.com/bastionsql/bastionsql/internal/kernel/ids"
	"github.com/bastionsql/bastionsql/internal/kernel/rbac"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/audit"
)

var (
	roleSlugPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{1,62}$`)
	builtinRoleIDs  = map[string]bool{
		rbac.RoleViewer: true, rbac.RoleAuthor: true, rbac.RoleDeveloper: true,
		rbac.RoleReviewer: true, rbac.RoleAPIAdmin: true, rbac.RolePlatformAdmin: true, rbac.RoleAdmin: true,
	}
	validPermKeys = map[string]bool{
		rbac.PermAPIRead: true, rbac.PermAPIEdit: true, rbac.PermAPIPropose: true, rbac.PermAPIApprove: true,
		rbac.PermAPIActivate: true, rbac.PermAccessRequest: true, rbac.PermDatasourceManage: true,
		rbac.PermConsumerManage: true, rbac.PermComponentManage: true, rbac.PermIAMManage: true,
	}
)

func redactUpstreamSecrets(rel store.ReleaseRecord) store.ReleaseRecord {
	if len(rel.DefinitionJSON) == 0 {
		return rel
	}
	var def contract.APIDefinition
	if json.Unmarshal(rel.DefinitionJSON, &def) != nil || def.API.Upstream == nil || len(def.API.Upstream.Headers) == 0 {
		return rel
	}
	for k := range def.API.Upstream.Headers {
		def.API.Upstream.Headers[k] = "[REDACTED]"
	}
	if b, err := json.Marshal(def); err == nil {
		rel.DefinitionJSON = b
		if h, hErr := hash.DefinitionHash(def); hErr == nil {
			rel.DefinitionHash = h
		}
	}
	return rel
}

func validateCIDRList(cidrs []string) error {
	for _, raw := range cidrs {
		s := strings.TrimSpace(raw)
		if s == "" {
			continue
		}
		if _, err := netip.ParsePrefix(s); err == nil {
			continue
		}
		if _, err := netip.ParseAddr(s); err == nil {
			continue
		}
		return berr.New(berr.CodeValidationFailed, fmt.Sprintf("Invalid CIDR or IP address %q in consumer allowlist", raw))
	}
	return nil
}

type RedactedDatasource struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Dialect     string `json:"dialect"`
	Environment string `json:"environment"`
	Status      string `json:"status"`
	OwnerTeam   string `json:"ownerTeam,omitempty"`
}

// BundleSignature authenticates the bundle content. Value is an HMAC over the
// canonical JSON of the bundle with the signature field cleared.
type BundleSignature struct {
	Algorithm string `json:"algorithm"`
	KeyID     string `json:"keyId,omitempty"`
	Value     string `json:"value"`
}

type SnapshotBundle struct {
	Version     string                      `json:"version"`
	ExportedAt  time.Time                   `json:"exportedAt"`
	Datasources []RedactedDatasource        `json:"datasources"`
	APIs        []store.APIRecord           `json:"apis"`
	Releases    []store.ReleaseRecord       `json:"releases"`
	Consumers   []store.ConsumerRecord      `json:"consumers"`
	Bindings    []store.AccessBindingRecord `json:"bindings"`
	Components  []store.ComponentRecord     `json:"components,omitempty"`
	Roles       []store.RoleRecord          `json:"roles,omitempty"`
	Signature   *BundleSignature            `json:"signature,omitempty"`
}

type ImportSummary struct {
	OK                 bool `json:"ok"`
	ImportedAPIs       int  `json:"importedApis"`
	ImportedReleases   int  `json:"importedReleases"`
	ImportedConsumers  int  `json:"importedConsumers"`
	ImportedBindings   int  `json:"importedBindings"`
	ImportedComponents int  `json:"importedComponents"`
	ImportedRoles      int  `json:"importedRoles"`
	SkippedReleases    int  `json:"skippedReleases"`
}

// SigningPayload returns the canonical bytes covered by the bundle signature.
// The bundle is decoded with json.Number and re-canonicalized so exported
// indentation and json.RawMessage whitespace cannot change the signature.
func (b *SnapshotBundle) SigningPayload() ([]byte, error) {
	clone := *b
	clone.Signature = nil
	raw, err := json.Marshal(clone)
	if err != nil {
		return nil, err
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var obj any
	if err := dec.Decode(&obj); err != nil {
		return nil, err
	}
	return hash.CanonicalJSON(obj)
}

func Export(ctx context.Context, st store.Store) (*SnapshotBundle, error) {
	dss, err := st.ListDatasources(ctx)
	if err != nil {
		return nil, err
	}
	redacted := make([]RedactedDatasource, len(dss))
	for i, d := range dss {
		redacted[i] = RedactedDatasource{ID: d.ID, Name: d.Name, Dialect: d.Dialect, Environment: d.Environment, Status: d.Status, OwnerTeam: d.OwnerTeam}
	}
	apis, err := st.ListAPIs(ctx)
	if err != nil {
		return nil, err
	}
	releases, err := st.ListActiveReleases(ctx)
	if err != nil {
		return nil, err
	}
	safeReleases := make([]store.ReleaseRecord, len(releases))
	for i, rel := range releases {
		safeReleases[i] = redactUpstreamSecrets(rel)
	}
	consumers, err := st.ListConsumers(ctx)
	if err != nil {
		return nil, err
	}
	bindings, err := st.ListBindings(ctx, store.BindingFilter{})
	if err != nil {
		return nil, err
	}
	components, err := st.ListComponents(ctx, "")
	if err != nil {
		return nil, err
	}
	roles, err := st.ListRoles(ctx)
	if err != nil {
		return nil, err
	}
	snap := &SnapshotBundle{Version: "bastionsql/v1", ExportedAt: time.Now().UTC(), Datasources: redacted, APIs: apis, Releases: safeReleases, Consumers: consumers, Bindings: bindings, Components: components, Roles: roles}
	payload, err := snap.SigningPayload()
	if err != nil {
		return nil, err
	}
	sig, err := st.SignBundle(ctx, payload)
	if err != nil {
		return nil, err
	}
	snap.Signature = &BundleSignature{Algorithm: "hmac-sha256", KeyID: "snapshot-v1", Value: sig}
	return snap, nil
}

func Import(ctx context.Context, st store.Store, actorID string, b *SnapshotBundle) (*ImportSummary, error) {
	if b == nil {
		return nil, berr.New(berr.CodeValidationFailed, "Snapshot bundle is required")
	}
	if b.Version != "" && b.Version != "bastionsql/v1" {
		return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Unsupported snapshot bundle version %q", b.Version))
	}
	if b.Signature == nil || b.Signature.Value == "" {
		return nil, berr.New(berr.CodeValidationFailed, "Snapshot bundle is unsigned; export it from a trusted BastionSQL instance")
	}
	if b.Signature.Algorithm != "" && b.Signature.Algorithm != "hmac-sha256" {
		return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Unsupported snapshot signature algorithm %q", b.Signature.Algorithm))
	}
	payload, err := b.SigningPayload()
	if err != nil {
		return nil, err
	}
	if err := st.VerifyBundle(ctx, payload, b.Signature.Value); err != nil {
		return nil, err
	}
	validated := make([]store.ReleaseRecord, len(b.Releases))
	for i, rel := range b.Releases {
		var def contract.APIDefinition
		if err := json.Unmarshal(rel.DefinitionJSON, &def); err != nil {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Corrupt release definition for %s v%d: %v", rel.APIID, rel.ReleaseNo, err))
		}
		if _, err := contract.CompileCapabilityIR(rel.APIID, def); err != nil {
			return nil, err
		}
		computed, err := hash.DefinitionHash(def)
		if err != nil {
			return nil, err
		}
		if rel.DefinitionHash == "" {
			rel.DefinitionHash = computed
		} else if rel.DefinitionHash != computed {
			var anyObj any
			if err := json.Unmarshal(rel.DefinitionJSON, &anyObj); err != nil {
				return nil, err
			}
			if alt, err := hash.DefinitionHash(anyObj); err != nil || rel.DefinitionHash != alt {
				return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Release %s v%d definitionHash mismatch", rel.APIID, rel.ReleaseNo))
			}
		}
		if rel.CreatedBy == "" {
			rel.CreatedBy = actorID
		}
		validated[i] = rel
	}

	for _, c := range b.Consumers {
		if err := validateCIDRList(c.AllowedCIDRs); err != nil {
			return nil, err
		}
	}
	for _, rl := range b.Roles {
		id := strings.ToLower(strings.TrimSpace(rl.ID))
		if !roleSlugPattern.MatchString(id) || builtinRoleIDs[id] {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Invalid or reserved role ID %q in snapshot bundle", rl.ID))
		}
		if len(rl.Permissions) == 0 {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Role %q must declare at least one permission", rl.ID))
		}
		for _, p := range rl.Permissions {
			if !validPermKeys[p] {
				return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Unknown permission key %q in role %q", p, rl.ID))
			}
		}
	}

	sum := &ImportSummary{OK: true}
	for _, a := range b.APIs {
		if err := st.UpsertAPI(ctx, a); err != nil {
			return nil, err
		}
		sum.ImportedAPIs++
	}
	for _, rel := range validated {
		ex, err := st.GetReleaseVersion(ctx, rel.APIID, rel.Environment, rel.ReleaseNo)
		if err != nil {
			return nil, err
		}
		if ex == nil {
			if err := st.CreateRelease(ctx, rel); err != nil {
				return nil, err
			}
			sum.ImportedReleases++
		} else {
			sum.SkippedReleases++
		}
	}
	for _, c := range b.Consumers {
		if err := st.UpsertConsumer(ctx, c); err != nil {
			return nil, err
		}
		sum.ImportedConsumers++
	}
	for _, bind := range b.Bindings {
		if err := st.UpsertBinding(ctx, bind); err != nil {
			return nil, err
		}
		sum.ImportedBindings++
	}
	for _, comp := range b.Components {
		switch comp.Kind {
		case "param_schema", "mask_profile", "row_scope", "guardrail_profile":
		default:
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Unsupported component kind %q for %s", comp.Kind, comp.ID))
		}
		if len(comp.SpecJSON) > 0 && !json.Valid(comp.SpecJSON) {
			return nil, berr.New(berr.CodeValidationFailed, fmt.Sprintf("Invalid JSON spec on component %s", comp.ID))
		}
		if comp.CreatedBy == "" {
			comp.CreatedBy = actorID
		}
		if err := st.UpsertComponent(ctx, comp); err != nil {
			return nil, err
		}
		sum.ImportedComponents++
	}
	for _, rl := range b.Roles {
		if rl.CreatedBy == "" {
			rl.CreatedBy = actorID
		}
		if err := st.UpsertRole(ctx, rl); err != nil {
			return nil, err
		}
		sum.ImportedRoles++
	}
	metaBytes, _ := json.Marshal(sum)
	if _, err := st.AppendAudit(ctx, audit.Event{
		EventID: ids.New("evt_", 16), ActorID: actorID, Action: "snapshot.imported",
		ResourceType: "snapshot", ResourceID: b.Version, Summary: "Portable snapshot imported", MetadataJSON: string(metaBytes),
	}); err != nil {
		return nil, err
	}
	if bus := st.EventBus(); bus != nil {
		if err := bus.Publish(ctx, store.DomainEvent{Type: "snapshot.imported", Payload: map[string]any{"importedApis": sum.ImportedAPIs}}); err != nil {
			return nil, err
		}
	}
	return sum, nil
}
