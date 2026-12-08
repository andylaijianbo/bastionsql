package environment

import "testing"

func TestNormalize(t *testing.T) {
	for raw, want := range map[string]string{
		"":        "",
		"  DEV ":  Dev,
		"Test":    Test,
		"prod":    Prod,
		"  ":      "",
		"Staging": "staging",
	} {
		if got := Normalize(raw); got != want {
			t.Errorf("Normalize(%q) = %q, want %q", raw, got, want)
		}
	}
}

func TestDefault(t *testing.T) {
	for raw, want := range map[string]string{
		"":       Prod,
		"  ":     Prod,
		" DEV  ": Dev,
		"test":   Test,
		"qa":     "qa",
	} {
		if got := Default(raw); got != want {
			t.Errorf("Default(%q) = %q, want %q", raw, got, want)
		}
	}
}

func TestValid(t *testing.T) {
	for raw, want := range map[string]bool{
		"dev": true, " TEST ": true, "Prod": true,
		"": false, "staging": false,
	} {
		if got := Valid(raw); got != want {
			t.Errorf("Valid(%q) = %v, want %v", raw, got, want)
		}
	}
}
