package cli

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"text/tabwriter"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/kernel/text"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/spf13/cobra"
)

func newCatalogCmd(opts *cliOpts) *cobra.Command {
	cmd := &cobra.Command{Use: "catalog", Short: "Discover published APIs, export OpenAPI 3.1, and request access"}

	var lsEnv string
	lsCmd := &cobra.Command{
		Use:   "ls",
		Short: "List published APIs in the developer catalog",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			type catalogItem struct {
				ID              string                 `json:"id"`
				Name            string                 `json:"name"`
				Environment     string                 `json:"environment"`
				ActiveReleaseNo int                    `json:"activeReleaseNo"`
				Method          string                 `json:"method"`
				Path            string                 `json:"path"`
				Toolset         string                 `json:"toolset"`
				OBO             bool                   `json:"obo"`
				Definition      contract.APIDefinition `json:"definition,omitempty"`
			}
			var res struct {
				Items []catalogItem `json:"items"`
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/apis?published=true&env="+url.QueryEscape(lsEnv), nil, &res); err != nil {
				return err
			}
			filtered := make([]catalogItem, 0, len(res.Items))
			for _, it := range res.Items {
				if it.ActiveReleaseNo == 0 {
					continue
				}
				if lsEnv != "" && it.Environment != "" && it.Environment != lsEnv {
					continue
				}
				filtered = append(filtered, it)
			}
			return c.render(cmd, map[string]any{"items": filtered}, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "API_ID\tMETHOD\tPATH\tTOOLSET\tENV\tRELEASE\tOBO")
				for _, it := range filtered {
					fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\tv%d\t%t\n",
						it.ID, it.Method, it.Path, it.Toolset, it.Environment, it.ActiveReleaseNo, it.OBO)
				}
			})
		},
	}
	lsCmd.Flags().StringVar(&lsEnv, "env", "", "Filter by environment (dev|test|prod)")

	var oaAPI, oaEnv string
	openAPICmd := &cobra.Command{
		Use:   "openapi",
		Short: "Fetch live OpenAPI 3.1 specification from the catalog",
		RunE: func(cmd *cobra.Command, args []string) error {
			q := url.Values{}
			if oaAPI != "" {
				q.Set("apiId", oaAPI)
			}
			if oaEnv != "" {
				q.Set("env", oaEnv)
			}
			path := "/api/v1/catalog/openapi"
			if enc := q.Encode(); enc != "" {
				path += "?" + enc
			}
			c := newAPIClient(opts)
			raw, err := c.do(cmd.Context(), http.MethodGet, path, nil, nil)
			if err != nil {
				return err
			}
			var buf bytes.Buffer
			if json.Indent(&buf, raw, "", "  ") == nil {
				_, _ = buf.WriteTo(cmd.OutOrStdout())
				fmt.Fprintln(cmd.OutOrStdout())
				return nil
			}
			_, err = cmd.OutOrStdout().Write(raw)
			return err
		},
	}
	openAPICmd.Flags().StringVar(&oaAPI, "api", "", "Single API ID filter")
	openAPICmd.Flags().StringVar(&oaEnv, "env", "prod", "Target environment")

	var reqCons, reqAPI, reqEnv, reqFields, reqReason string
	var reqRate int
	reqCmd := &cobra.Command{
		Use:   "request-access",
		Short: "Submit a consumer access binding request for human review",
		RunE: func(cmd *cobra.Command, args []string) error {
			if reqCons == "" || reqAPI == "" {
				return errors.New("--consumer and --api are required")
			}
			c := newAPIClient(opts)
			var res store.AccessRequestRecord
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/access-requests", map[string]any{
				"consumerId":      reqCons,
				"apiId":           reqAPI,
				"environment":     reqEnv,
				"requestedFields": text.SplitCSV(reqFields),
				"rateLimitPerMin": reqRate,
				"reason":          reqReason,
			}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Submitted access request %s (%s -> %s/%s) state=%s\n", res.ID, res.ConsumerID, res.APIID, res.Environment, res.State)
			})
		},
	}
	reqCmd.Flags().StringVar(&reqCons, "consumer", "", "Consumer ID")
	reqCmd.Flags().StringVar(&reqAPI, "api", "", "API ID")
	reqCmd.Flags().StringVar(&reqEnv, "env", "prod", "Target environment")
	reqCmd.Flags().StringVar(&reqFields, "fields", "", "Comma-separated allowed field names")
	reqCmd.Flags().IntVar(&reqRate, "rate", 60, "Requested rate limit per minute")
	reqCmd.Flags().StringVar(&reqReason, "reason", "", "Business justification")

	cmd.AddCommand(lsCmd, openAPICmd, reqCmd)
	return cmd
}

func newComponentCmd(opts *cliOpts) *cobra.Command {
	cmd := &cobra.Command{Use: "component", Short: "Manage reusable parameter, masking, row-scope, and guardrail components"}

	var lsKind string
	lsCmd := &cobra.Command{
		Use:   "ls",
		Short: "List reusable API components",
		RunE: func(cmd *cobra.Command, args []string) error {
			path := "/api/v1/components"
			if lsKind != "" {
				path += "?kind=" + url.QueryEscape(lsKind)
			}
			c := newAPIClient(opts)
			var res struct {
				Items []store.ComponentRecord `json:"items"`
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, path, nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "ID\tKIND\tNAME\tCREATED_BY")
				for _, it := range res.Items {
					fmt.Fprintf(w, "%s\t%s\t%s\t%s\n", it.ID, it.Kind, it.Name, it.CreatedBy)
				}
			})
		},
	}
	lsCmd.Flags().StringVar(&lsKind, "kind", "", "Filter by kind (param_schema|mask_profile|row_scope|guardrail_profile)")

	var applyFile string
	applyCmd := &cobra.Command{
		Use:   "apply",
		Short: "Create or update a reusable API component from a JSON/YAML file",
		RunE: func(cmd *cobra.Command, args []string) error {
			if applyFile == "" {
				return errors.New("--file (-f) is required")
			}
			var body struct {
				ID          string          `json:"id"`
				Kind        string          `json:"kind"`
				Name        string          `json:"name"`
				Description string          `json:"description"`
				Spec        json.RawMessage `json:"spec"`
			}
			if err := readStructuredFile(applyFile, &body); err != nil {
				return err
			}
			c := newAPIClient(opts)
			var res store.ComponentRecord
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/components", body, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Saved component %s (%s) %s\n", res.ID, res.Kind, res.Name)
			})
		},
	}
	applyCmd.Flags().StringVarP(&applyFile, "file", "f", "", "Component JSON or YAML file")

	delCmd := &cobra.Command{
		Use:   "delete <component-id>",
		Short: "Delete a reusable API component",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodDelete, "/api/v1/components/"+url.PathEscape(args[0]), nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Deleted component %s\n", args[0])
			})
		},
	}

	cmd.AddCommand(lsCmd, applyCmd, delCmd)
	return cmd
}

func newReviewCmd(opts *cliOpts) *cobra.Command {
	cmd := &cobra.Command{Use: "review", Short: "Inspect and decide human governance release and access queues"}

	lsCmd := &cobra.Command{
		Use:   "ls",
		Short: "List release candidates and pending consumer access requests",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var cands struct {
				Items []store.CandidateRecord `json:"items"`
			}
			var reqs struct {
				Items []store.AccessRequestRecord `json:"items"`
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/candidates", nil, &cands); err != nil {
				return err
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/access-requests?state="+store.AccessRequestPending, nil, &reqs); err != nil {
				return err
			}
			return c.render(cmd, map[string]any{"candidates": cands.Items, "accessRequests": reqs.Items}, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "CANDIDATE_ID\tAPI_ID\tENV\tSTATE\tPROPOSED_BY")
				for _, cd := range cands.Items {
					fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\n", cd.ID, cd.APIID, cd.Environment, cd.State, cd.ProposedBy)
				}
				fmt.Fprintln(w, "REQUEST_ID\tCONSUMER\tAPI_ID\tENV\tRATE\tREQUESTED_BY")
				for _, rq := range reqs.Items {
					fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%d/m\t%s\n", rq.ID, rq.ConsumerID, rq.APIID, rq.Environment, rq.RateLimitPerMin, rq.RequestedBy)
				}
			})
		},
	}

	var candComment string
	approveCmd := &cobra.Command{
		Use:   "approve <candidate-id>",
		Short: "Approve a release candidate",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res store.CandidateRecord
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/candidates/"+url.PathEscape(args[0])+"/approve", map[string]string{"comment": candComment}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Candidate %s state=%s\n", res.ID, res.State)
			})
		},
	}
	approveCmd.Flags().StringVar(&candComment, "comment", "", "Review comment")

	var rejectComment string
	rejectCandCmd := &cobra.Command{
		Use:   "reject <candidate-id>",
		Short: "Request changes on (reject) a release candidate",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res store.CandidateRecord
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/candidates/"+url.PathEscape(args[0])+"/reject", map[string]string{"comment": rejectComment}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Candidate %s state=%s\n", res.ID, res.State)
			})
		},
	}
	rejectCandCmd.Flags().StringVar(&rejectComment, "comment", "", "Rejection reason / requested changes")

	acceptanceCmd := &cobra.Command{
		Use:   "acceptance <candidate-id>",
		Short: "Run candidate acceptance tests against the candidate definition",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/candidates/"+url.PathEscape(args[0])+"/acceptance", map[string]any{}, &res); err != nil {
				return err
			}
			acceptance, _ := res["acceptance"].(map[string]any)
			passed, _ := acceptance["passed"].(bool)
			if err := c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Candidate %s acceptance=%t\n", args[0], passed)
				if reason, _ := acceptance["error"].(string); reason != "" {
					fmt.Fprintln(w, reason)
				}
			}); err != nil {
				return err
			}
			if !passed {
				return errors.New("candidate acceptance failed")
			}
			return nil
		},
	}

	activateCmd := &cobra.Command{
		Use:   "activate <candidate-id>",
		Short: "Activate an approved release candidate",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res store.ReleaseRecord
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/candidates/"+url.PathEscape(args[0])+"/activate", struct{}{}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Activated %s (%s) release v%d\n", res.APIID, res.Environment, res.ReleaseNo)
			})
		},
	}

	var accComment string
	approveAccCmd := &cobra.Command{
		Use:   "approve-access <request-id>",
		Short: "Approve a pending consumer access request",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/access-requests/"+url.PathEscape(args[0])+"/approve", map[string]string{"comment": accComment}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Approved access request %s\n", args[0])
			})
		},
	}
	approveAccCmd.Flags().StringVar(&accComment, "comment", "", "Review comment")

	var rejComment string
	rejectAccCmd := &cobra.Command{
		Use:   "reject-access <request-id>",
		Short: "Reject a pending consumer access request",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/access-requests/"+url.PathEscape(args[0])+"/reject", map[string]string{"comment": rejComment}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Rejected access request %s\n", args[0])
			})
		},
	}
	rejectAccCmd.Flags().StringVar(&rejComment, "comment", "", "Rejection reason")

	cmd.AddCommand(lsCmd, newImpactCmd(opts), acceptanceCmd, approveCmd, rejectCandCmd, activateCmd, approveAccCmd, rejectAccCmd)
	return cmd
}
