package cli

import (
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/andylaijianbo/bastionsql/internal/kernel/text"
	"github.com/andylaijianbo/bastionsql/internal/store"
	"github.com/spf13/cobra"
)

func newWebhookCmd(opts *cliOpts) *cobra.Command {
	cmd := &cobra.Command{Use: "webhook", Short: "Manage outbound governance webhooks"}

	lsCmd := &cobra.Command{
		Use:   "ls",
		Short: "List outbound governance webhooks",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res struct {
				Items []store.WebhookRecord `json:"items"`
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/webhooks", nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "ID\tNAME\tURL\tEVENTS\tENABLED\tSECRET")
				for _, wh := range res.Items {
					ev := "*"
					if len(wh.Events) > 0 {
						ev = strings.Join(wh.Events, ",")
					}
					fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%t\t%t\n", wh.ID, wh.Name, wh.URL, ev, wh.Enabled, wh.HasSecret)
				}
			})
		},
	}

	var wID, wName, wURL, wEvents, wSecret string
	var wDisabled bool
	createCmd := &cobra.Command{
		Use:   "create",
		Short: "Create or update an outbound governance webhook",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res store.WebhookRecord
			body := map[string]any{
				"id":      wID,
				"name":    wName,
				"url":     wURL,
				"events":  text.SplitCSV(wEvents),
				"secret":  wSecret,
				"enabled": !wDisabled,
			}
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/webhooks", body, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Saved webhook %s (%s -> %s)\n", res.ID, res.Name, res.URL)
			})
		},
	}
	createCmd.Flags().StringVar(&wID, "id", "", "Webhook ID")
	createCmd.Flags().StringVar(&wName, "name", "", "Webhook display name")
	createCmd.Flags().StringVar(&wURL, "url", "", "Target HTTPS/HTTP URL")
	createCmd.Flags().StringVar(&wEvents, "events", "*", "Comma-separated event topics")
	createCmd.Flags().StringVar(&wSecret, "secret", "", "Optional HMAC-SHA256 signing secret")
	createCmd.Flags().BoolVar(&wDisabled, "disabled", false, "Create webhook in disabled state")

	delCmd := &cobra.Command{
		Use:   "delete <webhook-id>",
		Short: "Delete an outbound webhook",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodDelete, "/api/v1/webhooks/"+url.PathEscape(args[0]), nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Deleted webhook %s\n", args[0])
			})
		},
	}

	testCmd := &cobra.Command{
		Use:   "test <webhook-id>",
		Short: "Send a signed test delivery for an outbound webhook",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/webhooks/"+url.PathEscape(args[0])+"/test", map[string]any{}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Tested webhook %s status=%v delivered=%v\n", args[0], res["status"], res["delivered"])
			})
		},
	}

	cmd.AddCommand(lsCmd, createCmd, delCmd, testCmd)
	return cmd
}

func newTicketCmd(opts *cliOpts) *cobra.Command {
	cmd := &cobra.Command{Use: "ticket", Short: "Request, approve, revoke, and list write approval tickets"}

	var reqAPI, reqEnv, reqReason string
	var reqRows, reqTTL int
	requestCmd := &cobra.Command{
		Use:   "request",
		Short: "Request human approval for a write above the batch threshold",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res store.WriteTicketRecord
			body := map[string]any{
				"apiId": reqAPI, "environment": reqEnv, "maxEstimatedRows": reqRows,
				"reason": reqReason, "expiresInSeconds": reqTTL,
			}
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/write-tickets", body, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Write ticket %s state=pending api=%s env=%s maxRows=%d\n", res.ID, res.APIID, res.Environment, res.MaxEstimatedRows)
			})
		},
	}
	requestCmd.Flags().StringVar(&reqAPI, "api", "", "API ID the write applies to")
	requestCmd.Flags().StringVar(&reqEnv, "env", "prod", "Environment: dev | test | prod")
	requestCmd.Flags().IntVar(&reqRows, "max-rows", 0, "Maximum estimated affected rows")
	requestCmd.Flags().StringVar(&reqReason, "reason", "", "Business reason for the write")
	requestCmd.Flags().IntVar(&reqTTL, "ttl-seconds", 0, "Request lifetime in seconds (default 86400, 300..604800)")
	_ = requestCmd.MarkFlagRequired("api")
	_ = requestCmd.MarkFlagRequired("max-rows")
	_ = requestCmd.MarkFlagRequired("reason")

	var lsAPI, lsEnv, lsState string
	lsCmd := &cobra.Command{
		Use:   "ls",
		Short: "List write approval tickets",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			q := url.Values{}
			if lsAPI != "" {
				q.Set("apiId", lsAPI)
			}
			if lsEnv != "" {
				q.Set("environment", lsEnv)
			}
			if lsState != "" {
				q.Set("state", lsState)
			}
			path := "/api/v1/write-tickets"
			if enc := q.Encode(); enc != "" {
				path += "?" + enc
			}
			var res struct {
				Items []store.WriteTicketRecord `json:"items"`
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, path, nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res.Items, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "TICKET_ID\tAPI_ID\tENV\tMAX_ROWS\tSTATE\tREQUESTED_BY\tAPPROVED_BY\tEXPIRES_AT")
				for _, t := range res.Items {
					expires := ""
					if t.ExpiresAt != nil {
						expires = t.ExpiresAt.UTC().Format(time.RFC3339)
					}
					fmt.Fprintf(w, "%s\t%s\t%s\t%d\t%s\t%s\t%s\t%s\n", t.ID, t.APIID, t.Environment, t.MaxEstimatedRows, writeTicketState(t), t.RequestedBy, t.ApprovedBy, expires)
				}
			})
		},
	}
	lsCmd.Flags().StringVar(&lsAPI, "api", "", "Filter by API ID")
	lsCmd.Flags().StringVar(&lsEnv, "env", "", "Filter by environment")
	lsCmd.Flags().StringVar(&lsState, "state", "", "Filter by state: pending | approved | consumed | expired")

	var approveTTL int
	approveCmd := &cobra.Command{
		Use:   "approve <ticket-id>",
		Short: "Approve a pending write ticket (separation of duties enforced)",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res store.WriteTicketRecord
			body := map[string]any{"expiresInSeconds": approveTTL}
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/write-tickets/"+url.PathEscape(args[0])+"/approve", body, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Write ticket %s state=approved api=%s env=%s approvedBy=%s\n", res.ID, res.APIID, res.Environment, res.ApprovedBy)
			})
		},
	}
	approveCmd.Flags().IntVar(&approveTTL, "ttl-seconds", 0, "Ticket lifetime in seconds after approval (default 86400, 300..604800)")

	revokeCmd := &cobra.Command{
		Use:   "revoke <ticket-id>",
		Short: "Revoke an unconsumed write ticket",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res store.WriteTicketRecord
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/write-tickets/"+url.PathEscape(args[0])+"/revoke", nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Write ticket %s revoked\n", res.ID)
			})
		},
	}

	cmd.AddCommand(requestCmd, lsCmd, approveCmd, revokeCmd)
	return cmd
}

func writeTicketState(t store.WriteTicketRecord) string {
	if t.ConsumedAt != nil {
		return "consumed"
	}
	if t.ExpiresAt != nil && !t.ExpiresAt.After(time.Now().UTC()) {
		return "expired"
	}
	if strings.TrimSpace(t.ApprovedBy) == "" {
		return "pending"
	}
	return "approved"
}
