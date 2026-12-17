package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"text/tabwriter"

	"github.com/bastionsql/bastionsql/internal/contract"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/hash"
	"github.com/bastionsql/bastionsql/internal/kernel/text"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/spf13/cobra"
)

func newAPICmd(opts *cliOpts) *cobra.Command {
	cmd := &cobra.Command{Use: "api", Short: "Author, lint, debug, propose, and rollback API contracts"}

	lsCmd := &cobra.Command{
		Use:   "ls",
		Short: "List governed API contracts",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res struct {
				Items []struct {
					ID              string                 `json:"id"`
					Name            string                 `json:"name"`
					Environment     string                 `json:"environment"`
					ActiveReleaseNo int                    `json:"activeReleaseNo"`
					Definition      contract.APIDefinition `json:"definition"`
				} `json:"items"`
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/apis", nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "ID\tMETHOD\tPATH\tTOOLSET\tENV\tRELEASE\tNAME")
				for _, it := range res.Items {
					fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\tv%d\t%s\n",
						it.ID, it.Definition.API.Method, it.Definition.API.Path, it.Definition.API.Toolset, it.Environment, it.ActiveReleaseNo, it.Name)
				}
			})
		},
	}

	getCmd := &cobra.Command{
		Use:   "get <api-id>",
		Short: "Get API contract details, lock state, releases, and candidates",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res struct {
				API      store.APIRecord       `json:"api"`
				Lock     *store.EditLockRecord `json:"lock"`
				Releases []store.ReleaseRecord `json:"releases"`
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/apis/"+url.PathEscape(args[0]), nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				lockHolder := "unlocked"
				if res.Lock != nil {
					lockHolder = res.Lock.HolderID
				}
				fmt.Fprintf(w, "API: %s (%s) active=v%d lock=%s\n", res.API.ID, res.API.Name, res.API.ActiveReleaseNo, lockHolder)
				fmt.Fprintln(w, "RELEASE\tENV\tHASH\tCREATED_BY")
				for _, rel := range res.Releases {
					shortHash := rel.DefinitionHash
					if len(shortHash) > 12 {
						shortHash = shortHash[:12]
					}
					fmt.Fprintf(w, "v%d\t%s\t%s\t%s\n", rel.ReleaseNo, rel.Environment, shortHash, rel.CreatedBy)
				}
			})
		},
	}

	var lintDialect string
	lintCmd := &cobra.Command{
		Use:   "lint <contract-file>",
		Short: "Offline lint a JSON/YAML API contract and AST-validate its SQL",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			def, err := loadAPIDefinitionFile(args[0])
			if err != nil {
				return err
			}
			ir, analysis, err := lintDefinition(def, lintDialect)
			if err != nil {
				return err
			}
			c := newAPIClient(opts)
			payload := map[string]any{"valid": true, "dialect": lintDialect, "capability": ir, "analysis": analysis}
			return c.render(cmd, payload, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "LINT PASS: %s (%s %s) dialect=%s tables=%s\n",
					ir.APIID, ir.Method, ir.Path, lintDialect, strings.Join(analysis.Tables, ","))
			})
		},
	}
	lintCmd.Flags().StringVar(&lintDialect, "dialect", "sqlite", "SQL dialect for AST check (sqlite|postgresql|mysql)")

	var applyFile string
	var keepLock bool
	applyCmd := &cobra.Command{
		Use:   "apply",
		Short: "Acquire edit lock, save API draft from JSON/YAML, and release lock",
		RunE: func(cmd *cobra.Command, args []string) error {
			if applyFile == "" {
				return errors.New("--file (-f) is required")
			}
			doc, err := readContract(applyFile)
			if err != nil {
				return err
			}
			def := doc.Definition
			c := newAPIClient(opts)
			saved, err := c.saveDraft(cmd.Context(), doc, keepLock)
			if err != nil {
				return err
			}
			return c.render(cmd, saved, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Saved draft for %s (%s %s)\n", def.API.ID, def.API.Method, def.API.Path)
			})
		},
	}
	applyCmd.Flags().StringVarP(&applyFile, "file", "f", "", "API contract JSON or YAML file")
	applyCmd.Flags().BoolVar(&keepLock, "keep-lock", false, "Retain edit lock after saving draft")

	var dbgEnv, dbgParams, dbgFields, dbgFile string
	var dbgRelease int
	var dbgMaxRows int
	debugCmd := &cobra.Command{
		Use:   "debug <api-id>",
		Short: "Execute a governed Debug Run against an API",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			paramMap := map[string]any{}
			if strings.TrimSpace(dbgParams) != "" {
				if err := json.Unmarshal([]byte(dbgParams), &paramMap); err != nil {
					return fmt.Errorf("invalid --params JSON: %w", err)
				}
			}
			req := map[string]any{
				"environment": dbgEnv,
				"params":      paramMap,
				"fields":      text.SplitCSV(dbgFields),
				"maxRows":     dbgMaxRows,
			}
			c := newAPIClient(opts)
			doc, source, err := c.selectDefinition(cmd.Context(), args[0], dbgEnv, dbgFile, dbgRelease)
			if err != nil {
				return err
			}
			defHash, err := hash.DefinitionHash(doc.Definition)
			if err != nil {
				return err
			}
			req["definition"] = doc.Definition
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/apis/"+url.PathEscape(args[0])+"/debug-run", req, &res); err != nil {
				return err
			}
			res["source"], res["environment"], res["definitionHash"] = source, dbgEnv, defHash
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				meta, _ := res["meta"].(map[string]any)
				fmt.Fprintf(w, "Debug Run %s (%s) source=%s hash=%s rowCount=%v traceId=%v\n", args[0], dbgEnv, source, defHash, meta["rowCount"], meta["traceId"])
			})
		},
	}
	debugCmd.Flags().StringVarP(&dbgFile, "file", "f", "", "Debug the definition in this file")
	debugCmd.Flags().IntVar(&dbgRelease, "release", 0, "Debug this release number in the target environment")
	debugCmd.MarkFlagsMutuallyExclusive("file", "release")
	debugCmd.Flags().StringVar(&dbgEnv, "env", "dev", "Target environment (dev|test|prod)")
	debugCmd.Flags().StringVar(&dbgParams, "params", "{}", "JSON object of request parameters")
	debugCmd.Flags().StringVar(&dbgFields, "fields", "", "Comma-separated projected field list")
	debugCmd.Flags().IntVar(&dbgMaxRows, "max-rows", 20, "Row limit override for debug preview")

	var proposeFile, proposeEnv string
	var proposeRelease int
	proposeCmd := &cobra.Command{
		Use:   "propose <api-id>",
		Short: "Propose a release candidate into the human approval queue",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			apiID := args[0]
			c := newAPIClient(opts)
			doc, source, err := c.selectDefinition(cmd.Context(), apiID, proposeEnv, proposeFile, proposeRelease)
			if err != nil {
				return err
			}
			body := map[string]any{"apiId": apiID, "environment": proposeEnv, "definition": doc.Definition}
			if doc.Cases != nil {
				body["acceptanceCases"] = doc.Cases
			}
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/candidates", body, &res); err != nil {
				return err
			}
			res["source"] = source
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				cand, _ := res["candidate"].(map[string]any)
				fmt.Fprintf(w, "Proposed candidate %v for %s (%s) state=%v source=%s hash=%v\n", cand["id"], apiID, proposeEnv, cand["state"], source, cand["definitionHash"])
			})
		},
	}
	proposeCmd.Flags().StringVarP(&proposeFile, "file", "f", "", "Optional contract JSON/YAML file")
	proposeCmd.Flags().IntVar(&proposeRelease, "release", 0, "Propose this release number in the target environment")
	proposeCmd.MarkFlagsMutuallyExclusive("file", "release")
	proposeCmd.Flags().StringVar(&proposeEnv, "env", defaultProjectEnv("prod"), "Target environment")

	var rbVersion int
	var rbEnv string
	rollbackCmd := &cobra.Command{
		Use:   "rollback <api-id>",
		Short: "Rollback an API environment to a previous release number",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if rbVersion <= 0 {
				return errors.New("--version must be > 0")
			}
			c := newAPIClient(opts)
			var res store.ReleaseRecord
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/apis/"+url.PathEscape(args[0])+"/rollback", map[string]any{"targetVersion": rbVersion, "environment": rbEnv}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Rolled back %s (%s) to release v%d\n", res.APIID, res.Environment, res.ReleaseNo)
			})
		},
	}
	rollbackCmd.Flags().IntVar(&rbVersion, "version", 0, "Target release number")
	rollbackCmd.Flags().StringVar(&rbEnv, "env", "prod", "Target environment")

	var diffFile, diffEnv string
	var diffExitCode bool
	diffCmd := &cobra.Command{
		Use:   "diff",
		Short: "Detect drift between local YAML/JSON contracts and the live Control Plane",
		RunE: func(cmd *cobra.Command, _ []string) error {
			if strings.TrimSpace(diffFile) == "" {
				return errors.New("--file (-f) is required")
			}
			files, err := collectContractFiles(diffFile)
			if err != nil {
				return err
			}
			c := newAPIClient(opts)
			type diffRow struct {
				File    string   `json:"file"`
				APIID   string   `json:"apiId"`
				Status  string   `json:"status"`
				Changes []string `json:"changes,omitempty"`
			}
			var rows []diffRow
			driftCount := 0
			for _, f := range files {
				def, err := loadAPIDefinitionFile(f)
				if err != nil {
					return fmt.Errorf("%s: %w", f, err)
				}
				if def.API.ID == "" {
					return fmt.Errorf("%s: api.id is required", f)
				}
				var info struct {
					Releases []store.ReleaseRecord `json:"releases"`
				}
				_, apiErr := c.do(cmd.Context(), http.MethodGet, "/api/v1/apis/"+url.PathEscape(def.API.ID), nil, &info)
				if apiErr != nil {
					var responseErr *apiError
					if errors.As(apiErr, &responseErr) &&
						(responseErr.Code == berr.CodeNotFound || responseErr.StatusCode == http.StatusNotFound) {
						rows = append(rows, diffRow{File: f, APIID: def.API.ID, Status: "NEW", Changes: []string{"api_missing"}})
						driftCount++
						continue
					}
					return apiErr
				}
				var activeRel *store.ReleaseRecord
				for i := range info.Releases {
					r := &info.Releases[i]
					if diffEnv != "" && r.Environment != diffEnv {
						continue
					}
					if activeRel == nil || r.ReleaseNo > activeRel.ReleaseNo {
						activeRel = r
					}
				}
				if activeRel == nil {
					rows = append(rows, diffRow{File: f, APIID: def.API.ID, Status: "NEW", Changes: []string{"no_release_in_" + diffEnv}})
					driftCount++
					continue
				}
				var liveDef contract.APIDefinition
				if err := json.Unmarshal(activeRel.DefinitionJSON, &liveDef); err != nil {
					return err
				}
				changes := computeContractDiff(def, liveDef)
				if len(changes) == 0 {
					rows = append(rows, diffRow{File: f, APIID: def.API.ID, Status: "UNCHANGED"})
				} else {
					rows = append(rows, diffRow{File: f, APIID: def.API.ID, Status: "CHANGED", Changes: changes})
					driftCount++
				}
			}
			if err := c.render(cmd, map[string]any{"environment": diffEnv, "driftCount": driftCount, "items": rows}, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "API_ID\tSTATUS\tCHANGES\tFILE")
				for _, r := range rows {
					chg := "-"
					if len(r.Changes) > 0 {
						chg = strings.Join(r.Changes, ",")
					}
					fmt.Fprintf(w, "%s\t%s\t%s\t%s\n", r.APIID, r.Status, chg, filepath.ToSlash(r.File))
				}
			}); err != nil {
				return err
			}
			if diffExitCode && driftCount > 0 {
				return fmt.Errorf("%w in %d API(s)", errDrift, driftCount)
			}
			return nil
		},
	}
	diffCmd.Flags().StringVarP(&diffFile, "file", "f", "", "API contract file or directory")
	diffCmd.Flags().StringVar(&diffEnv, "env", defaultProjectEnv("prod"), "Target environment")
	diffCmd.Flags().BoolVar(&diffExitCode, "exit-code", false, "Exit 0 for no changes, 2 for drift, 1 for errors")

	cacheCmd := &cobra.Command{Use: "cache", Short: "Manage per-API response cache"}
	cachePurgeCmd := &cobra.Command{
		Use:   "purge <api-id>",
		Short: "Purge cached responses for an API",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res struct {
				APIID  string `json:"apiId"`
				Purged int    `json:"purged"`
			}
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/apis/"+url.PathEscape(args[0])+"/cache/purge", map[string]any{}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Purged %d cached response entries for %s\n", res.Purged, res.APIID)
			})
		},
	}
	cacheCmd.AddCommand(cachePurgeCmd)

	cmd.AddCommand(lsCmd, getCmd, lintCmd, diffCmd, applyCmd, debugCmd, proposeCmd, rollbackCmd, cacheCmd)
	return cmd
}

func collectContractFiles(target string) ([]string, error) {
	st, err := os.Stat(target)
	if err != nil {
		return nil, err
	}
	if !st.IsDir() {
		return []string{target}, nil
	}
	entries, err := os.ReadDir(target)
	if err != nil {
		return nil, err
	}
	var files []string
	for _, ent := range entries {
		if ent.IsDir() {
			continue
		}
		ext := strings.ToLower(filepath.Ext(ent.Name()))
		if ext == ".yaml" || ext == ".yml" || ext == ".json" {
			files = append(files, filepath.Join(target, ent.Name()))
		}
	}
	sort.Strings(files)
	if len(files) == 0 {
		return nil, fmt.Errorf("no .yaml/.yml/.json contract files found in %s", target)
	}
	return files, nil
}

// Compare the full wire definition so future contract fields participate automatically.
func computeContractDiff(local, live contract.APIDefinition) []string {
	tree := func(def contract.APIDefinition) map[string]any {
		def.SQL = strings.TrimSpace(def.SQL)
		def.API.Method = strings.ToUpper(def.API.Method)
		def.API.Path = strings.TrimRight(def.API.Path, "/")
		def.Params = append(def.Params[:0:0], def.Params...)
		defaultSource := "QUERY"
		if def.API.Method != "" && def.API.Method != "GET" && def.API.Method != "HEAD" && def.API.Method != "DELETE" {
			defaultSource = "BODY"
		}
		for i := range def.Params {
			p := &def.Params[i]
			p.Type = strings.ToUpper(p.Type)
			p.Source = strings.ToUpper(text.FirstNonEmpty(p.Source, defaultSource))
		}
		raw, _ := json.Marshal(def)
		var m map[string]any
		dec := json.NewDecoder(strings.NewReader(string(raw)))
		dec.UseNumber()
		_ = dec.Decode(&m)
		return m
	}
	var changes []string
	var walk func(string, map[string]any, map[string]any)
	walk = func(prefix string, a, b map[string]any) {
		for k, va := range a {
			vb, exists := b[k]
			if exists && reflect.DeepEqual(va, vb) {
				continue
			}
			ma, aObject := va.(map[string]any)
			mb, bObject := vb.(map[string]any)
			if aObject && bObject {
				walk(prefix+k+".", ma, mb)
			} else {
				changes = append(changes, prefix+k)
			}
		}
		for k := range b {
			if _, ok := a[k]; !ok {
				changes = append(changes, prefix+k)
			}
		}
	}
	walk("", tree(local), tree(live))
	sort.Strings(changes)
	return changes
}
