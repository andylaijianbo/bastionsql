package governance

import (
	"context"
	"encoding/json"
	"slices"
	"strings"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/environment"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/params"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

// Sandbox cases store inputs and assertions. Credentials and response bodies
// are never part of the acceptance request schema.
type SandboxCase struct {
	Environment     string         `json:"environment"`
	ReleaseNo       int            `json:"releaseNo"`
	Draft           bool           `json:"draft,omitempty"`
	Name            string         `json:"name"`
	Params          map[string]any `json:"params"`
	ExpectMinRows   int            `json:"expectMinRows"`
	ExpectFields    []string       `json:"expectFields"`
	ForbiddenFields []string       `json:"forbiddenFields"`
	OBOUserID       string         `json:"oboUserId,omitempty"`
	DryRun          bool           `json:"dryRun,omitempty"`
}

var credKeyReplacer = strings.NewReplacer("-", "", "_", "")

func containsCredential(value any) bool {
	switch v := value.(type) {
	case map[string]any:
		for key, item := range v {
			k := credKeyReplacer.Replace(strings.ToLower(key))
			for _, sensitive := range []string{"password", "authorization", "token", "secret", "apikey", "cookie", "credential"} {
				if strings.Contains(k, sensitive) {
					return true
				}
			}
			if containsCredential(item) {
				return true
			}
		}
	case []any:
		for _, item := range v {
			if containsCredential(item) {
				return true
			}
		}
	case string:
		lower := strings.ToLower(strings.TrimSpace(v))
		if strings.Contains(lower, "bsql_") || strings.Contains(lower, "bearer ") {
			return true
		}
		// A JSON-typed parameter can itself be encoded as a string.
		if strings.HasPrefix(lower, "{") || strings.HasPrefix(lower, "[") {
			var nested any
			if json.Unmarshal([]byte(v), &nested) == nil {
				return containsCredential(nested)
			}
		}
	}
	return false
}

func (s *Service) SaveSandboxCase(ctx context.Context, actor *store.AccountRecord, apiID string, input SandboxCase) error {
	if err := s.requireAny(ctx, actor, rbac.PermAPIEdit); err != nil {
		return err
	}
	if err := s.checkEditLock(ctx, apiID, actor.ID); err != nil {
		return err
	}
	c := AcceptanceCase{Name: strings.TrimSpace(input.Name), Params: input.Params, ExpectMinRows: input.ExpectMinRows,
		ExpectFields: input.ExpectFields, ForbiddenCols: input.ForbiddenFields, OBOUserID: input.OBOUserID, DryRun: input.DryRun}
	if c.Name == "" || c.ExpectMinRows < 0 {
		return berr.New(berr.CodeValidationFailed, "Enter a case name and a nonnegative minimum row count")
	}
	if containsCredential(c.Params) || containsCredential(c.Name) || containsCredential(c.OBOUserID) {
		return berr.New(berr.CodeValidationFailed, "Remove credentials from the example before saving")
	}
	if !environment.Valid(input.Environment) || (input.Draft && input.ReleaseNo != 0) || (!input.Draft && input.ReleaseNo < 1) {
		return berr.New(berr.CodeValidationFailed, "Select a saved draft or a published release")
	}
	var definition json.RawMessage
	if input.Draft {
		rec, err := s.store.GetAPI(ctx, apiID)
		if err != nil {
			return err
		}
		if rec == nil || len(rec.DraftDefinitionJSON) == 0 {
			return berr.New(berr.CodeNotFound, "Saved draft not found")
		}
		definition = rec.DraftDefinitionJSON
	} else {
		rel, err := s.store.GetReleaseVersion(ctx, apiID, input.Environment, input.ReleaseNo)
		if err != nil {
			return err
		}
		if rel == nil {
			return berr.New(berr.CodeNotFound, "Sandbox release not found")
		}
		definition = rel.DefinitionJSON
	}
	var def contract.APIDefinition
	if err := json.Unmarshal(definition, &def); err != nil {
		return err
	}
	for name := range c.Params {
		if !slices.ContainsFunc(def.Params, func(p params.ParamDef) bool { return p.Name == name }) {
			return berr.New(berr.CodeValidationFailed, "Save only parameters declared in the contract")
		}
	}
	if _, err := params.CoerceAndValidate(def.Params, c.Params); err != nil {
		return err
	}
	for _, name := range c.ExpectFields {
		if containsCredential(name) || slices.Contains(c.ForbiddenCols, name) {
			return berr.New(berr.CodeValidationFailed, "Check required and forbidden field names")
		}
	}
	for _, name := range c.ForbiddenCols {
		if containsCredential(name) {
			return berr.New(berr.CodeValidationFailed, "Check forbidden field names")
		}
	}
	raw, err := json.Marshal(c)
	if err != nil {
		return err
	}
	added, err := s.store.AppendAcceptanceCase(ctx, apiID, c.Name, raw)
	if err != nil {
		return err
	}
	if !added {
		return berr.New(berr.CodeValidationFailed, "An acceptance case with this name already exists")
	}
	s.appendAudit(ctx, actor.ID, "api.acceptance_case_added", "api", apiID, "Sandbox acceptance case saved", nil)
	return nil
}
