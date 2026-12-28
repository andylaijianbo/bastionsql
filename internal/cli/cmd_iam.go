package cli

import (
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/andylaijianbo/bastionsql/internal/kernel/rbac"
	"github.com/andylaijianbo/bastionsql/internal/kernel/text"
	"github.com/andylaijianbo/bastionsql/internal/store"
	"github.com/spf13/cobra"
)

func newUserCmd(opts *cliOpts) *cobra.Command {
	cmd := &cobra.Command{Use: "user", Short: "Manage human/service accounts and personal author tokens"}

	lsCmd := &cobra.Command{
		Use:   "ls",
		Short: "List all user accounts",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res struct {
				Items []store.AccountRecord `json:"items"`
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/accounts", nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "ID\tNAME\tKIND\tROLES\tDEPT\tREGION\tSTATUS")
				for _, a := range res.Items {
					fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\t%s\t%s\n",
						a.ID, a.Name, a.Kind, strings.Join(a.Roles, ","), a.Department, a.Region, a.Status)
				}
			})
		},
	}

	var id, name, kind, roles, team, dept, region, password string
	createCmd := &cobra.Command{
		Use:   "create",
		Short: "Create or update a user account",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res store.AccountRecord
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/accounts", map[string]any{
				"id": id, "name": name, "kind": kind, "roles": text.SplitCSV(roles),
				"team": team, "department": dept, "region": region, "password": password,
			}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Saved user %s (%s) roles=%s\n", res.ID, res.Name, strings.Join(res.Roles, ","))
			})
		},
	}
	createCmd.Flags().StringVar(&id, "id", "", "Account slug ID")
	createCmd.Flags().StringVar(&name, "name", "", "Display name")
	createCmd.Flags().StringVar(&kind, "kind", "human", "Account kind (human|service)")
	createCmd.Flags().StringVar(&roles, "roles", rbac.RoleViewer, "Comma-separated role IDs")
	createCmd.Flags().StringVar(&team, "team", "", "Team")
	createCmd.Flags().StringVar(&dept, "department", "", "Department")
	createCmd.Flags().StringVar(&region, "region", "", "Region")
	createCmd.Flags().StringVar(&password, "password", "", "Optional interactive login password")

	statusCmd := func(use, short, targetStatus string) *cobra.Command {
		return &cobra.Command{
			Use:   use + " <account-id>",
			Short: short,
			Args:  cobra.ExactArgs(1),
			RunE: func(cmd *cobra.Command, args []string) error {
				c := newAPIClient(opts)
				var res store.AccountRecord
				if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/accounts/"+url.PathEscape(args[0])+"/status", map[string]string{"status": targetStatus}, &res); err != nil {
					return err
				}
				return c.render(cmd, res, func(w *tabwriter.Writer) {
					fmt.Fprintf(w, "Account %s status=%s\n", res.ID, res.Status)
				})
			},
		}
	}

	tokCmd := &cobra.Command{Use: "token", Short: "List, issue, and revoke personal author tokens"}
	lsTokCmd := &cobra.Command{
		Use:   "ls <account-id>",
		Short: "List personal author tokens for an account",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res struct {
				Items []store.AuthorTokenRecord `json:"items"`
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/accounts/"+url.PathEscape(args[0])+"/tokens", nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "TOKEN_ID\tNAME\tPREFIX\tREVOKED\tEXPIRES_AT\tCREATED_AT")
				for _, t := range res.Items {
					rev := "-"
					if t.RevokedAt != nil {
						rev = t.RevokedAt.Format(time.RFC3339)
					}
					exp := "never"
					if t.ExpiresAt != nil {
						exp = t.ExpiresAt.Format(time.RFC3339)
						if !t.ExpiresAt.After(time.Now()) {
							exp += " (expired)"
						}
					}
					fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\t%s\n", t.ID, t.Name, t.Prefix, rev, exp, t.CreatedAt.Format(time.RFC3339))
				}
			})
		},
	}
	var tokName string
	var tokDays int
	issueTokCmd := &cobra.Command{
		Use:   "issue <account-id>",
		Short: "Issue a personal CLI author token (bsql_a_*)",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res map[string]any
			payload := map[string]any{"name": tokName}
			if cmd.Flags().Changed("days") {
				payload["expiresInDays"] = tokDays
			}
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/accounts/"+url.PathEscape(args[0])+"/tokens", payload, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Issued author token %v for %s (expires %v): %v\n", res["tokenId"], args[0], res["expiresAt"], res["token"])
			})
		},
	}
	issueTokCmd.Flags().StringVar(&tokName, "name", "cli-token", "Token label")
	issueTokCmd.Flags().IntVar(&tokDays, "days", 7, "Expiration in days (1-30; omit for the server default of 7 days)")

	revokeTokCmd := &cobra.Command{
		Use:   "revoke <token-id>",
		Short: "Revoke a personal author token",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodDelete, "/api/v1/author-tokens/"+url.PathEscape(args[0]), nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Revoked author token %s\n", args[0])
			})
		},
	}
	tokCmd.AddCommand(lsTokCmd, issueTokCmd, revokeTokCmd)

	cmd.AddCommand(lsCmd, createCmd, statusCmd("disable", "Disable an account", "disabled"), statusCmd("enable", "Enable an account", "active"), tokCmd)
	return cmd
}

func newRoleCmd(opts *cliOpts) *cobra.Command {
	cmd := &cobra.Command{Use: "role", Short: "Inspect built-in RBAC matrix and manage custom roles"}

	lsCmd := &cobra.Command{
		Use:   "ls",
		Short: "List built-in and custom RBAC roles",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res struct {
				Builtin []store.RoleRecord `json:"builtin"`
				Custom  []store.RoleRecord `json:"custom"`
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/roles", nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "ID\tTYPE\tNAME\tPERMISSIONS")
				for _, r := range res.Builtin {
					fmt.Fprintf(w, "%s\tbuiltin\t%s\t%s\n", r.ID, r.Name, strings.Join(r.Permissions, ","))
				}
				for _, r := range res.Custom {
					fmt.Fprintf(w, "%s\tcustom\t%s\t%s\n", r.ID, r.Name, strings.Join(r.Permissions, ","))
				}
			})
		},
	}

	var rID, rName, rDesc, rPerms string
	createCmd := &cobra.Command{
		Use:   "create",
		Short: "Create or update a custom RBAC role",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res store.RoleRecord
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/roles", map[string]any{
				"id": rID, "name": rName, "description": rDesc, "permissions": text.SplitCSV(rPerms),
			}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Saved role %s (%s) permissions=%s\n", res.ID, res.Name, strings.Join(res.Permissions, ","))
			})
		},
	}
	createCmd.Flags().StringVar(&rID, "id", "", "Custom role slug ID")
	createCmd.Flags().StringVar(&rName, "name", "", "Display name")
	createCmd.Flags().StringVar(&rDesc, "description", "", "Role description")
	createCmd.Flags().StringVar(&rPerms, "permissions", "", "Comma-separated permission keys")

	delCmd := &cobra.Command{
		Use:   "delete <role-id>",
		Short: "Delete a custom RBAC role",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodDelete, "/api/v1/roles/"+url.PathEscape(args[0]), nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Deleted role %s\n", args[0])
			})
		},
	}

	cmd.AddCommand(lsCmd, createCmd, delCmd)
	return cmd
}

func newConsumerCmd(opts *cliOpts) *cobra.Command {
	cmd := &cobra.Command{Use: "consumer", Short: "Manage AI consumers, API keys, and access bindings"}

	lsCmd := &cobra.Command{
		Use:   "ls",
		Short: "List registered consumers and key counts",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res struct {
				Items []struct {
					ID           string                           `json:"id"`
					Name         string                           `json:"name"`
					Kind         string                           `json:"kind"`
					Team         string                           `json:"team"`
					Status       string                           `json:"status"`
					AllowedCIDRs []string                         `json:"allowedCidrs"`
					Credentials  []store.ConsumerCredentialRecord `json:"credentials"`
				} `json:"items"`
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, "/api/v1/consumers", nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "ID\tNAME\tKIND\tTEAM\tSTATUS\tCIDRS\tKEYS")
				for _, cons := range res.Items {
					cidrs := "*"
					if len(cons.AllowedCIDRs) > 0 {
						cidrs = strings.Join(cons.AllowedCIDRs, ",")
					}
					fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\t%s\t%d\n", cons.ID, cons.Name, cons.Kind, cons.Team, cons.Status, cidrs, len(cons.Credentials))
				}
			})
		},
	}

	var cID, cName, cKind, cTeam, cCIDRs string
	createCmd := &cobra.Command{
		Use:   "create",
		Short: "Create or update a consumer",
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res store.ConsumerRecord
			body := map[string]any{
				"id":           cID,
				"name":         cName,
				"kind":         cKind,
				"team":         cTeam,
				"allowedCidrs": text.SplitCSV(cCIDRs),
			}
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/consumers", body, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Saved consumer %s (%s)\n", res.ID, res.Name)
			})
		},
	}
	createCmd.Flags().StringVar(&cID, "id", "", "Consumer ID")
	createCmd.Flags().StringVar(&cName, "name", "", "Consumer display name")
	createCmd.Flags().StringVar(&cKind, "kind", "agent", "Consumer kind (agent|service)")
	createCmd.Flags().StringVar(&cTeam, "team", "", "Owning team")
	createCmd.Flags().StringVar(&cCIDRs, "cidrs", "", "Comma-separated IP CIDR allowlist (e.g. 10.0.0.0/8,127.0.0.1/32)")

	consumerStatusCmd := func(use, short, targetStatus string) *cobra.Command {
		return &cobra.Command{
			Use:   use + " <consumer-id>",
			Short: short,
			Args:  cobra.ExactArgs(1),
			RunE: func(cmd *cobra.Command, args []string) error {
				c := newAPIClient(opts)
				var res store.ConsumerRecord
				if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/consumers/"+url.PathEscape(args[0])+"/status", map[string]string{"status": targetStatus}, &res); err != nil {
					return err
				}
				return c.render(cmd, res, func(w *tabwriter.Writer) {
					fmt.Fprintf(w, "Consumer %s status=%s\n", res.ID, res.Status)
				})
			},
		}
	}

	keyCmd := &cobra.Command{Use: "key", Short: "Issue and revoke consumer API keys"}
	var kName string
	var kDays int
	issueKeyCmd := &cobra.Command{
		Use:   "issue <consumer-id>",
		Short: "Issue a consumer API key (bsql_c_*)",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res map[string]any
			payload := map[string]any{"name": kName}
			if cmd.Flags().Changed("days") {
				payload["expiresInDays"] = kDays
			}
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/consumers/"+url.PathEscape(args[0])+"/credentials", payload, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Issued consumer key %v for %s (expires %v): %v\n", res["credentialId"], args[0], res["expiresAt"], res["token"])
			})
		},
	}
	issueKeyCmd.Flags().StringVar(&kName, "name", "default-key", "Key label")
	issueKeyCmd.Flags().IntVar(&kDays, "days", 90, "Expiration in days (1-180; omit for the server default of 90 days)")

	revokeKeyCmd := &cobra.Command{
		Use:   "revoke <credential-id>",
		Short: "Revoke a consumer API credential",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodDelete, "/api/v1/credentials/"+url.PathEscape(args[0]), nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Revoked consumer credential %s\n", args[0])
			})
		},
	}
	keyCmd.AddCommand(issueKeyCmd, revokeKeyCmd)

	bindCmd := &cobra.Command{Use: "binding", Short: "Manage consumer API access bindings"}
	var bLsCons, bLsAPI, bLsEnv string
	lsBindCmd := &cobra.Command{
		Use:   "ls",
		Short: "List consumer API access bindings",
		RunE: func(cmd *cobra.Command, _ []string) error {
			q := url.Values{}
			if bLsCons != "" {
				q.Set("consumerId", bLsCons)
			}
			if bLsAPI != "" {
				q.Set("apiId", bLsAPI)
			}
			if bLsEnv != "" {
				q.Set("environment", bLsEnv)
			}
			path := "/api/v1/bindings"
			if enc := q.Encode(); enc != "" {
				path += "?" + enc
			}
			c := newAPIClient(opts)
			var res struct {
				Items []store.AccessBindingRecord `json:"items"`
			}
			if _, err := c.do(cmd.Context(), http.MethodGet, path, nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintln(w, "BINDING_ID\tCONSUMER\tAPI_ID\tENV\tRATE\tFIELDS")
				for _, b := range res.Items {
					flds := "*"
					if len(b.AllowedFields) > 0 {
						flds = strings.Join(b.AllowedFields, ",")
					}
					fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%d/m\t%s\n", b.ID, b.ConsumerID, b.APIID, b.Environment, b.RateLimitPerMin, flds)
				}
			})
		},
	}
	lsBindCmd.Flags().StringVar(&bLsCons, "consumer", "", "Filter by consumer ID")
	lsBindCmd.Flags().StringVar(&bLsAPI, "api", "", "Filter by API ID")
	lsBindCmd.Flags().StringVar(&bLsEnv, "env", "", "Filter by environment")

	var bID, bCons, bAPI, bEnv, bFields string
	var bRate int
	createBindCmd := &cobra.Command{
		Use:   "create",
		Short: "Create or update a consumer API access binding",
		RunE: func(cmd *cobra.Command, _ []string) error {
			if bCons == "" || bAPI == "" {
				return errors.New("--consumer and --api are required")
			}
			c := newAPIClient(opts)
			var res store.AccessBindingRecord
			if _, err := c.do(cmd.Context(), http.MethodPost, "/api/v1/bindings", map[string]any{
				"id":              bID,
				"consumerId":      bCons,
				"apiId":           bAPI,
				"environment":     bEnv,
				"allowedFields":   text.SplitCSV(bFields),
				"rateLimitPerMin": bRate,
			}, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Saved binding %s (%s -> %s/%s rate=%d/m)\n", res.ID, res.ConsumerID, res.APIID, res.Environment, res.RateLimitPerMin)
			})
		},
	}
	createBindCmd.Flags().StringVar(&bID, "id", "", "Optional binding ID")
	createBindCmd.Flags().StringVar(&bCons, "consumer", "", "Consumer ID")
	createBindCmd.Flags().StringVar(&bAPI, "api", "", "API ID")
	createBindCmd.Flags().StringVar(&bEnv, "env", defaultProjectEnv("prod"), "Environment (dev|test|prod)")
	createBindCmd.Flags().StringVar(&bFields, "fields", "", "Comma-separated allowed field names")
	createBindCmd.Flags().IntVar(&bRate, "rate", 120, "Rate limit per minute")

	revokeBindCmd := &cobra.Command{
		Use:   "revoke <binding-id>",
		Short: "Revoke an active access binding",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			c := newAPIClient(opts)
			var res map[string]any
			if _, err := c.do(cmd.Context(), http.MethodDelete, "/api/v1/bindings/"+url.PathEscape(args[0]), nil, &res); err != nil {
				return err
			}
			return c.render(cmd, res, func(w *tabwriter.Writer) {
				fmt.Fprintf(w, "Revoked access binding %s\n", args[0])
			})
		},
	}
	bindCmd.AddCommand(lsBindCmd, createBindCmd, revokeBindCmd)

	cmd.AddCommand(
		lsCmd,
		createCmd,
		consumerStatusCmd("enable", "Enable a consumer", "active"),
		consumerStatusCmd("disable", "Disable a consumer", "disabled"),
		keyCmd,
		bindCmd,
	)
	return cmd
}
