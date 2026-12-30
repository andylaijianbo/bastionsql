package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"

	"github.com/andylaijianbo/bastionsql/v2/internal/contract"
	"github.com/andylaijianbo/bastionsql/v2/internal/governance"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/sqlast"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
)

// A contract can be a flat definition or a document with a definition key.
// A nil case list inherits saved cases. An explicit empty list clears them.
type contractDocument struct {
	Definition contract.APIDefinition
	Cases      []governance.AcceptanceCase
}

func readContract(path string) (contractDocument, error) {
	var raw json.RawMessage
	if err := readStructuredFile(path, &raw); err != nil {
		return contractDocument{}, err
	}
	var body struct {
		Definition json.RawMessage             `json:"definition"`
		Cases      []governance.AcceptanceCase `json:"acceptanceCases"`
	}
	if err := json.Unmarshal(raw, &body); err != nil {
		return contractDocument{}, err
	}
	if body.Definition != nil {
		raw = body.Definition
	}
	doc := contractDocument{Cases: body.Cases}
	if err := json.Unmarshal(raw, &doc.Definition); err != nil {
		return doc, err
	}
	if doc.Definition.API.ID == "" {
		return doc, errors.New("contract file must specify api.id")
	}
	return doc, nil
}

func loadAPIDefinitionFile(path string) (contract.APIDefinition, error) {
	doc, err := readContract(path)
	return doc.Definition, err
}

func lintDefinition(def contract.APIDefinition, dialect string) (*contract.CapabilityIR, sqlast.Analysis, error) {
	return lintDefinitionWithAnalyzer(def, dialect, nil)
}

func lintDefinitionWithAnalyzer(def contract.APIDefinition, dialect string, az *sqlast.Analyzer) (*contract.CapabilityIR, sqlast.Analysis, error) {
	var analysis sqlast.Analysis
	ir, err := contract.CompileCapabilityIR(def.API.ID, def)
	if err != nil {
		return nil, analysis, fmt.Errorf("contract compile failed: %w", err)
	}
	if ir.Kind == contract.KindHTTPUpstream || ir.Kind == contract.KindWorkflow {
		return ir, analysis, nil
	}
	if az == nil {
		az, err = sqlast.NewAnalyzer(64, 2)
		if err != nil {
			return nil, analysis, err
		}
	}
	if ir.Kind == contract.KindSQLWrite {
		analysis, err = az.ValidateSingleWrite(def.SQL, dialect)
	} else {
		analysis, err = az.ValidateReadOnly(def.SQL, dialect)
	}
	if err != nil {
		return nil, analysis, fmt.Errorf("SQL AST lint failed (%s): %w", dialect, err)
	}
	return ir, analysis, nil
}

func (c *apiClient) saveDraft(ctx context.Context, doc contractDocument, keepLock bool) (saved map[string]any, err error) {
	id := doc.Definition.API.ID
	lock := "/api/v1/apis/" + url.PathEscape(id) + "/lock"
	if _, err = c.do(ctx, http.MethodPost, lock, struct{}{}, nil); err != nil {
		return nil, fmt.Errorf("acquire lock for %s: %w", id, err)
	}
	if !keepLock {
		defer func() {
			_, unlockErr := c.do(context.WithoutCancel(ctx), http.MethodDelete, lock, nil, nil)
			// An expired lock has nothing to release; the save itself stands.
			var apiErr *apiError
			if errors.As(unlockErr, &apiErr) && apiErr.StatusCode == http.StatusNotFound {
				return
			}
			if unlockErr != nil {
				err = errors.Join(err, fmt.Errorf("release lock for %s: %w", id, unlockErr))
			}
		}()
	}
	body := map[string]any{"id": id, "definition": doc.Definition, "acceptanceCases": doc.Cases}
	_, err = c.do(ctx, http.MethodPost, "/api/v1/apis", body, &saved)
	return saved, err
}

// Legacy APIs can have published releases but no saved draft.
func (c *apiClient) selectDefinition(ctx context.Context, id, env, file string, version int) (contractDocument, string, error) {
	var doc contractDocument
	if version < 0 || (file != "" && version > 0) {
		return doc, "", errors.New("select either --file or a positive --release")
	}
	if file != "" {
		doc, err := readContract(file)
		if err == nil && doc.Definition.API.ID != id {
			err = fmt.Errorf("file contains API %q, requested %q", doc.Definition.API.ID, id)
		}
		return doc, "file", err
	}
	var info struct {
		API      store.APIRecord       `json:"api"`
		Releases []store.ReleaseRecord `json:"releases"`
	}
	if _, err := c.do(ctx, http.MethodGet, "/api/v1/apis/"+url.PathEscape(id)+"?env="+url.QueryEscape(env), nil, &info); err != nil {
		return doc, "", err
	}
	if version == 0 && len(info.API.DraftDefinitionJSON) > 0 {
		if err := json.Unmarshal(info.API.DraftDefinitionJSON, &doc.Definition); err != nil {
			return doc, "", err
		}
		if info.API.AcceptanceCases != "" {
			if err := json.Unmarshal([]byte(info.API.AcceptanceCases), &doc.Cases); err != nil {
				return doc, "", err
			}
		}
		return doc, "draft", nil
	}
	var picked *store.ReleaseRecord
	for i := range info.Releases {
		r := &info.Releases[i]
		if r.Environment == env && (version == 0 || r.ReleaseNo == version) && (picked == nil || r.ReleaseNo > picked.ReleaseNo) {
			picked = r
		}
	}
	if picked == nil {
		return doc, "", fmt.Errorf("no matching definition for %s in %s (release %d); supply --file", id, env, version)
	}
	err := json.Unmarshal(picked.DefinitionJSON, &doc.Definition)
	return doc, fmt.Sprintf("release:v%d", picked.ReleaseNo), err
}
