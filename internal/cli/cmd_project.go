package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"
	"strings"
	"text/tabwriter"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/governance"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/spf13/cobra"
	"gopkg.in/yaml.v3"
)

// Only authored component fields participate in plans. Store audit fields never
// enter the equality check or the request payload.
type componentSpec struct {
	ID          string          `json:"id"`
	Kind        string          `json:"kind"`
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Spec        json.RawMessage `json:"spec"`
}

type projectResource struct {
	File      string   `json:"file"`
	Kind      string   `json:"kind"`
	ID        string   `json:"id"`
	Status    string   `json:"status"`
	Changes   []string `json:"changes,omitempty"`
	Error     string   `json:"error,omitempty"`
	api       contractDocument
	component componentSpec
}

func manifestFiles(root string, patterns []string) ([]string, error) {
	seen := make(map[string]bool)
	var files []string
	for _, pattern := range patterns {
		if !filepath.IsLocal(pattern) {
			return nil, fmt.Errorf("manifest pattern must be project-relative: %q", pattern)
		}
		matches, err := filepath.Glob(filepath.Join(root, filepath.FromSlash(pattern)))
		if err != nil {
			return nil, err
		}
		if len(matches) == 0 {
			return nil, fmt.Errorf("manifest pattern %q matches no files", pattern)
		}
		for _, name := range matches {
			if !seen[name] {
				seen[name] = true
				files = append(files, name)
			}
		}
	}
	sort.Strings(files)
	return files, nil
}

var componentID = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{1,63}$`)

func readComponent(path string) (componentSpec, error) {
	var c componentSpec
	if err := readStructuredFile(path, &c); err != nil {
		return c, err
	}
	c.Name = strings.TrimSpace(c.Name)
	c.Description = strings.TrimSpace(c.Description)
	if !componentID.MatchString(c.ID) || c.Name == "" {
		return c, errors.New("component requires a stable lowercase id and a name")
	}
	switch c.Kind {
	case "param_schema", "mask_profile", "row_scope", "guardrail_profile":
	default:
		return c, fmt.Errorf("unknown component kind %q", c.Kind)
	}
	if len(c.Spec) == 0 {
		c.Spec = json.RawMessage("{}")
	}
	return c, nil
}

func readProject(dialect string) (projectConfig, []projectResource, error) {
	var pc projectConfig
	_, manifest := loadProjectConfig()
	if manifest == "" {
		return pc, nil, errors.New("bastionsql.yaml not found in this directory or its parents")
	}
	raw, err := os.ReadFile(manifest)
	if err != nil {
		return pc, nil, err
	}
	if err = yaml.Unmarshal(raw, &pc); err != nil {
		return pc, nil, fmt.Errorf("%s: %w", manifest, err)
	}
	if pc.Version != "bastionsql/v1" || strings.TrimSpace(pc.Project) == "" {
		return pc, nil, errors.New("bastionsql.yaml requires version bastionsql/v1 and a project name")
	}
	root := filepath.Dir(manifest)
	var items []projectResource
	for _, group := range []struct {
		kind     string
		patterns []string
	}{{"component", pc.Components}, {"api", pc.Contracts}} {
		files, err := manifestFiles(root, group.patterns)
		if err != nil {
			return pc, nil, err
		}
		seen := make(map[string]string)
		for _, name := range files {
			rel, err := filepath.Rel(root, name)
			if err != nil {
				return pc, nil, err
			}
			it := projectResource{File: filepath.ToSlash(rel), Kind: group.kind, Status: "VALID"}
			if group.kind == "component" {
				it.component, err = readComponent(name)
				it.ID = it.component.ID
			} else {
				it.api, err = readContract(name)
				it.ID = it.api.Definition.API.ID
				if err == nil {
					_, _, err = lintDefinition(it.api.Definition, dialect)
				}
			}
			if err != nil {
				return pc, nil, fmt.Errorf("%s: %w", rel, err)
			}
			if first, ok := seen[it.ID]; ok {
				return pc, nil, fmt.Errorf("duplicate %s %q in %s and %s", group.kind, it.ID, first, rel)
			}
			seen[it.ID] = rel
			items = append(items, it)
		}
	}
	if len(items) == 0 {
		return pc, nil, errors.New("project does not declare any contracts or components")
	}
	return pc, items, nil
}

// Compare with editable drafts. Applying a project never promotes a release.
func (c *apiClient) planResources(ctx context.Context, items []projectResource) error {
	var components map[string]componentSpec
	for i := range items {
		it := &items[i]
		it.Status = "UNCHANGED"
		if it.Kind == "component" {
			if components == nil {
				var res struct {
					Items []componentSpec `json:"items"`
				}
				if _, err := c.do(ctx, http.MethodGet, "/api/v1/components", nil, &res); err != nil {
					return err
				}
				components = make(map[string]componentSpec, len(res.Items))
				for _, rec := range res.Items {
					components[rec.ID] = rec
				}
			}
			cur, ok := components[it.ID]
			if !ok {
				it.Status = "NEW"
				continue
			}
			if cur.Name != it.component.Name || cur.Kind != it.component.Kind || cur.Description != it.component.Description {
				it.Changes = append(it.Changes, "metadata")
			}
			a, err := normalizedJSON(cur.Spec)
			if err != nil {
				return err
			}
			b, err := normalizedJSON(it.component.Spec)
			if err != nil {
				return err
			}
			if !reflect.DeepEqual(a, b) {
				it.Changes = append(it.Changes, "spec")
			}
		} else {
			var res struct {
				API store.APIRecord `json:"api"`
			}
			_, err := c.do(ctx, http.MethodGet, "/api/v1/apis/"+url.PathEscape(it.ID), nil, &res)
			if err != nil {
				var apiErr *apiError
				if errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusNotFound {
					it.Status = "NEW"
					continue
				}
				return err
			}
			if len(res.API.DraftDefinitionJSON) == 0 {
				it.Changes = append(it.Changes, "draft")
			} else {
				var live contract.APIDefinition
				if err := json.Unmarshal(res.API.DraftDefinitionJSON, &live); err != nil {
					return err
				}
				it.Changes = computeContractDiff(it.api.Definition, live)
			}
			if it.api.Cases != nil {
				var cases []governance.AcceptanceCase
				if res.API.AcceptanceCases != "" {
					if err := json.Unmarshal([]byte(res.API.AcceptanceCases), &cases); err != nil {
						return err
					}
				}
				if (len(cases) > 0 || len(it.api.Cases) > 0) && !reflect.DeepEqual(cases, it.api.Cases) {
					it.Changes = append(it.Changes, "acceptanceCases")
				}
			}
		}
		if len(it.Changes) > 0 {
			it.Status = "CHANGED"
		}
	}
	return nil
}

func normalizedJSON(raw json.RawMessage) (any, error) {
	var val any
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.UseNumber()
	err := dec.Decode(&val)
	return val, err
}

func (c *apiClient) applyResources(ctx context.Context, items []projectResource) error {
	for i := range items {
		it := &items[i]
		if it.Status == "UNCHANGED" {
			continue
		}
		var err error
		if it.Kind == "component" {
			_, err = c.do(ctx, http.MethodPost, "/api/v1/components", it.component, nil)
		} else {
			_, err = c.saveDraft(ctx, it.api, false)
		}
		if err != nil {
			it.Status, it.Error = "FAILED", err.Error()
			return fmt.Errorf("apply %s %s: %w", it.Kind, it.ID, err)
		}
		it.Status = "APPLIED"
	}
	return nil
}

func newProjectCmd(opts *cliOpts) *cobra.Command {
	root := &cobra.Command{Use: "project", Short: "Validate, preview, and apply a manifest of API drafts and components"}
	for _, action := range []string{"lint", "plan", "apply"} {
		var dialect, env string
		var exitCode bool
		short := map[string]string{"lint": "Validate every file offline", "plan": "Preview changes against saved drafts and components", "apply": "Save changed drafts and components"}[action]
		sub := &cobra.Command{Use: action, Short: short, Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, _ []string) error {
			pc, items, err := readProject(dialect)
			if err != nil {
				return err
			}
			c := newAPIClient(opts)
			payload := map[string]any{"project": pc.Project, "items": items}
			if action != "lint" {
				payload["server"], payload["context"], payload["environment"] = c.server, opts.Context, env
				if err := c.planResources(cmd.Context(), items); err != nil {
					return err
				}
			}
			var runErr error
			if action == "apply" {
				runErr = c.applyResources(cmd.Context(), items)
			}
			if err := c.render(cmd, payload, func(w *tabwriter.Writer) {
				if action != "lint" {
					fmt.Fprintf(w, "Project %s on %s (context=%s, release environment=%s)\n", pc.Project, c.server, opts.Context, env)
				}
				fmt.Fprintln(w, "KIND\tID\tSTATUS\tFILE\tCHANGES")
				for _, it := range items {
					fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\n", it.Kind, it.ID, it.Status, it.File, strings.Join(it.Changes, ","))
				}
			}); err != nil {
				return err
			}
			if runErr != nil {
				return runErr
			}
			if exitCode {
				for _, it := range items {
					if it.Status != "UNCHANGED" {
						return errDrift
					}
				}
			}
			return nil
		}}
		sub.Flags().StringVar(&dialect, "dialect", "sqlite", "SQL dialect for offline validation")
		if action != "lint" {
			sub.Flags().StringVar(&env, "env", defaultProjectEnv("prod"), "Intended release environment (drafts and components are shared)")
		}
		if action == "plan" {
			sub.Flags().BoolVar(&exitCode, "exit-code", false, "Exit 2 when changes are needed")
		}
		root.AddCommand(sub)
	}
	return root
}
