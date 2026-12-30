package cli

import (
	"fmt"
	"net/http"
	"net/url"
	"text/tabwriter"

	"github.com/andylaijianbo/bastionsql/v2/internal/governance"
	"github.com/andylaijianbo/bastionsql/v2/internal/store"
	"github.com/spf13/cobra"
)

func newImpactCmd(opts *cliOpts) *cobra.Command {
	return &cobra.Command{Use: "impact <candidate-id>", Short: "Explain compatibility, permission and consumer impact", Args: cobra.ExactArgs(1), RunE: func(cmd *cobra.Command, args []string) error {
		c := newAPIClient(opts)
		var res governance.ImpactReport
		if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/candidates/"+url.PathEscape(args[0])+"/impact", nil, &res); err != nil {
			return err
		}
		return c.render(cmd, res, func(w *tabwriter.Writer) {
			fmt.Fprintf(w, "%s (%s) base=v%d\n", res.APIID, res.Environment, res.BaseRelease)
			fmt.Fprintln(w, "CATEGORY\tCHANGE\tSUBJECT\tCHANNEL")
			for _, ch := range res.Compatibility {
				fmt.Fprintf(w, "compatibility\t%s\t%s\t%s\n", ch.Code, ch.Subject, ch.Channel)
			}
			for _, ch := range res.Permissions {
				fmt.Fprintf(w, "permission\t%s\t%s\t%s\n", ch.Code, ch.Subject, ch.Channel)
			}
			fmt.Fprintln(w, "BOUND CONSUMER\tAPPLICABLE CHANGES")
			for _, b := range res.Bindings {
				fmt.Fprintf(w, "%s\t%d\n", b.ConsumerID, len(b.Changes))
			}
			if res.Incomplete {
				fmt.Fprintln(w, "Warning: invocation history is incomplete for this period.")
			}
			fmt.Fprintf(w, "Observed since %s: %v\n", res.ObservedSince.Format("2006-01-02"), res.ObservedConsumers)
		})
	}}
}

func newTraceCmd(opts *cliOpts) *cobra.Command {
	root := &cobra.Command{Use: "trace", Short: "Inspect data plane invocation records"}
	root.AddCommand(&cobra.Command{Use: "get <trace-id>", Short: "Look up recorded invocations by exact trace ID", Args: cobra.ExactArgs(1), RunE: func(cmd *cobra.Command, args []string) error {
		c := newAPIClient(opts)
		var res struct {
			Items []store.InvocationRecord `json:"items"`
		}
		if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/invocations?traceId="+url.QueryEscape(args[0]), nil, &res); err != nil {
			return err
		}
		for _, it := range res.Items {
			if it.TraceID != args[0] {
				return fmt.Errorf("server did not honor the trace filter")
			}
		}
		if err := c.render(cmd, res, func(w *tabwriter.Writer) {
			fmt.Fprintln(w, "TRACE\tAPI\tENV\tRELEASE\tCHANNEL\tOUTCOME\tCONSUMER\tDURATION_MS\tERROR")
			for _, it := range res.Items {
				fmt.Fprintf(w, "%s\t%s\t%s\tv%d\t%s\t%s\t%s\t%d\t%s\n", it.TraceID, it.APIID, it.Environment, it.ReleaseNo, it.Channel, it.Outcome, it.ConsumerID, it.DurationMs, it.ErrorCode)
			}
		}); err != nil {
			return err
		}
		if len(res.Items) == 0 {
			return fmt.Errorf("no retained invocation for trace %q", args[0])
		}
		return nil
	}})
	return root
}
