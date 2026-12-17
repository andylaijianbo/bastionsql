package cli

import (
	"testing"

	"github.com/spf13/cobra"
)

func TestApplyContextEnvOnlyFillsEmptyDefaults(t *testing.T) {
	cmdWith := func(def string, args ...string) (*cobra.Command, *string) {
		var env string
		cmd := &cobra.Command{Use: "x"}
		cmd.Flags().StringVar(&env, "env", def, "")
		if err := cmd.Flags().Parse(args); err != nil {
			t.Fatal(err)
		}
		return cmd, &env
	}
	for _, tc := range []struct {
		name, def, ctx, want string
		args                 []string
	}{
		{"filter picks up context", "", "test", "test", nil},
		{"filter without context stays all", "", "", "", nil},
		{"own default kept (api debug)", "dev", "prod", "dev", nil},
		{"own default kept (propose)", "prod", "dev", "prod", nil},
		{"explicit flag wins", "", "prod", "dev", []string{"--env", "dev"}},
	} {
		cmd, env := cmdWith(tc.def, tc.args...)
		if err := applyContextEnv(cmd, tc.ctx); err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		if *env != tc.want {
			t.Errorf("%s: env = %q, want %q", tc.name, *env, tc.want)
		}
	}
	cmd, _ := cmdWith("prod", "--env", "staging")
	if err := applyContextEnv(cmd, ""); err == nil {
		t.Fatal("unknown environment was accepted")
	}
	if err := applyContextEnv(&cobra.Command{Use: "no-env"}, "prod"); err != nil {
		t.Fatalf("command without --env: %v", err)
	}
}
