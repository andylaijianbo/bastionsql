package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"text/tabwriter"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/environment"
	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/text"
	"github.com/spf13/cobra"
)

var contextName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`)

func contextPath(name string) (string, error) {
	base, err := configFilePath()
	if err != nil {
		return "", err
	}
	if name == "" || name == "default" {
		return base, nil
	}
	if !contextName.MatchString(name) {
		return "", fmt.Errorf("invalid context name %q", name)
	}
	return filepath.Join(base+".contexts", name+".json"), nil
}

func loadContext(name string) (cliConfig, error) {
	path, err := contextPath(name)
	if err != nil {
		return cliConfig{}, err
	}
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) && (name == "" || name == "default") {
		return cliConfig{}, nil
	}
	if err != nil {
		return cliConfig{}, fmt.Errorf("read context %q: %w", name, err)
	}
	var cfg cliConfig
	if err = json.Unmarshal(raw, &cfg); err != nil {
		return cfg, fmt.Errorf("decode %s: %w", path, err)
	}
	return cfg, nil
}

func saveLocalFile(path string, raw []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".bastionsql-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.Write(raw)
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

func saveContext(name string, cfg cliConfig) error {
	path, err := contextPath(name)
	if err != nil {
		return err
	}
	raw, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	return saveLocalFile(path, raw)
}

func selectedContext(flag string) (string, error) {
	if name := text.FirstNonEmpty(flag, os.Getenv("BASTION_CONTEXT")); name != "" {
		return name, nil
	}
	path, err := configFilePath()
	if err != nil {
		return "", err
	}
	b, err := os.ReadFile(path + ".current")
	if errors.Is(err, os.ErrNotExist) {
		return "default", nil
	}
	if err != nil {
		return "", err
	}
	return text.FirstNonEmpty(strings.TrimSpace(string(b)), "default"), nil
}

func validateServer(address string) error {
	u, err := url.Parse(address)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return errors.New("server must be an HTTP(S) base URL without credentials, query or fragment")
	}
	return nil
}

func (opts *cliOpts) selectContext(cmd *cobra.Command) error {
	name, err := selectedContext(opts.Context)
	if err != nil {
		return err
	}
	cfg, err := loadContext(name)
	if err != nil {
		return err
	}
	opts.Context, opts.profile = name, cfg
	return applyContextEnv(cmd, cfg.Environment)
}

// applyContextEnv gives the context's environment to an --env flag the user
// did not set, but only when the command has no default of its own: a command
// that defaults to dev (api debug) or prod (propose) keeps that default, and
// filters that default to "all" pick up the context. Every --env value is
// then validated here, so commands need not check it themselves.
func applyContextEnv(cmd *cobra.Command, contextEnv string) error {
	f := cmd.Flags().Lookup("env")
	if f == nil {
		return nil
	}
	if !f.Changed && f.DefValue == "" && contextEnv != "" {
		if err := cmd.Flags().Set("env", contextEnv); err != nil {
			return err
		}
	}
	if v := f.Value.String(); v != "" && !environment.Valid(v) {
		return fmt.Errorf("unknown environment %q (want %s)", v, strings.Join(environment.All(), ", "))
	}
	return nil
}

func (opts *cliOpts) saveIdentity(server, token, account string) error {
	cfg := opts.profile
	if cfg.Server != "" && cfg.Server != server && opts.Context != "default" {
		return errors.New("login target differs from this context; use context set to change its server")
	}
	cfg.Server, cfg.Token, cfg.Account = server, token, account
	return saveContext(opts.Context, cfg)
}

func newContextCmd(opts *cliOpts) *cobra.Command {
	root := &cobra.Command{Use: "context", Short: "Manage named control and data plane connections"}
	var server, data, env, tokenEnv string
	set := &cobra.Command{Use: "set <name>", Short: "Save a named target and its default environment", Args: cobra.ExactArgs(1), RunE: func(cmd *cobra.Command, args []string) error {
		name := args[0]
		if _, err := contextPath(name); err != nil {
			return err
		}
		cfg, err := loadContext(name)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		if err := validateServer(server); err != nil {
			return err
		}
		server = strings.TrimRight(server, "/")
		if cfg.Server != server {
			cfg.Account, cfg.Token = "", ""
		}
		cfg.Server = server
		if cmd.Flags().Changed("data-server") {
			if data != "" {
				if err := validateServer(data); err != nil {
					return err
				}
			}
			cfg.DataServer = strings.TrimRight(data, "/")
		}
		if cmd.Flags().Changed("consumer-token-env") {
			if tokenEnv != "" && !regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`).MatchString(tokenEnv) {
				return errors.New("invalid environment variable name")
			}
			cfg.ConsumerTokenEnv = tokenEnv
		}
		if cmd.Flags().Changed("environment") {
			if env != "" && !environment.Valid(env) {
				return fmt.Errorf("unknown environment %q", env)
			}
			cfg.Environment = environment.Normalize(env)
		}
		if err := saveContext(name, cfg); err != nil {
			return err
		}
		saved := map[string]string{"name": name, "server": server, "dataServer": cfg.DataServer, "environment": cfg.Environment}
		return newAPIClient(opts).render(cmd, saved, func(w *tabwriter.Writer) {
			fmt.Fprintf(w, "Saved context %s (%s, %s)\n", name, server, cfg.Environment)
		})
	}}
	set.Flags().StringVar(&server, "control-server", "", "Control plane URL")
	_ = set.MarkFlagRequired("control-server")
	set.Flags().StringVar(&tokenEnv, "consumer-token-env", "", "Environment variable holding this context's consumer credential")
	set.Flags().StringVar(&data, "data-server", "", "Separate data plane URL (default: control plane)")
	set.Flags().StringVar(&env, "environment", "", "Environment for commands whose --env has no default of its own, such as ls filters (dev|test|prod; empty clears it)")
	use := &cobra.Command{Use: "use <name>", Short: "Select the default context", Args: cobra.ExactArgs(1), RunE: func(cmd *cobra.Command, args []string) error {
		if _, err := loadContext(args[0]); err != nil {
			return err
		}
		p, err := configFilePath()
		if err != nil {
			return err
		}
		if err := saveLocalFile(p+".current", []byte(args[0]+"\n")); err != nil {
			return err
		}
		return newAPIClient(opts).render(cmd, map[string]string{"current": args[0]}, func(w *tabwriter.Writer) {
			fmt.Fprintln(w, args[0])
		})
	}}
	ls := &cobra.Command{Use: "ls", Short: "List configured contexts without credentials", Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, _ []string) error {
		p, err := configFilePath()
		if err != nil {
			return err
		}
		entries, err := os.ReadDir(p + ".contexts")
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		names := []string{"default"}
		for _, e := range entries {
			if !e.IsDir() && strings.HasSuffix(e.Name(), ".json") {
				names = append(names, strings.TrimSuffix(e.Name(), ".json"))
			}
		}
		items := make([]map[string]string, 0, len(names))
		for _, name := range names {
			cfg, err := loadContext(name)
			if err != nil {
				return err
			}
			items = append(items, map[string]string{"name": name, "server": cfg.Server, "dataServer": cfg.DataServer, "environment": cfg.Environment, "account": cfg.Account})
		}
		return newAPIClient(opts).render(cmd, map[string]any{"current": opts.Context, "items": items}, func(w *tabwriter.Writer) {
			fmt.Fprintln(w, "CONTEXT\tSERVER\tENV\tACCOUNT")
			for _, it := range items {
				name := it["name"]
				if name == opts.Context {
					name += " *"
				}
				fmt.Fprintf(w, "%s\t%s\t%s\t%s\n", name, it["server"], it["environment"], it["account"])
			}
		})
	}}
	root.AddCommand(set, use, ls)
	return root
}
