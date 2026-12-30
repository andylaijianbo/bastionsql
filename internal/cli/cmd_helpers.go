package cli

import (
	"fmt"
	"net/http"
	"net/url"
	"text/tabwriter"

	"github.com/spf13/cobra"
)

// deleteByIDCmd builds a command that sends DELETE pathPrefix+<id> and prints
// "<done> <id>". The JSON output is the server response map.
func deleteByIDCmd(opts *cliOpts, use, short, pathPrefix, done string) *cobra.Command {
	return &cobra.Command{
		Use:   use,
		Short: short,
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodDelete, pathPrefix+url.PathEscape(args[0]), nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "%s %s\n", done, args[0])
			})
		},
	}
}

// setStatusCmd builds a command that posts {"status": targetStatus} to
// pathPrefix+<id>+"/status" and renders the returned record of type T.
func setStatusCmd[T any](opts *cliOpts, use, short, pathPrefix, targetStatus string, line func(T) string) *cobra.Command {
	return &cobra.Command{
		Use:   use,
		Short: short,
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res T
			if _, err := c.do(cmd.Context(), http.MethodPost, pathPrefix+url.PathEscape(args[0])+"/status", map[string]string{"status": targetStatus}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, line(res))
			})
		},
	}
}

// queryPath appends the non-empty key/value pairs in kv to path as an encoded
// query string.
func queryPath(path string, kv ...string) string {
	q := url.Values{}
	for i := 0; i+1 < len(kv); i += 2 {
		if kv[i+1] != "" {
			q.Set(kv[i], kv[i+1])
		}
	}
	if enc := q.Encode(); enc != "" {
		path += "?" + enc
	}
	return path
}
