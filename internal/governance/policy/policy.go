package policy

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"

	"github.com/bastionsql/bastionsql/internal/kernel/environment"
	"github.com/bastionsql/bastionsql/internal/kernel/rbac"
	"gopkg.in/yaml.v3"
)

const (
	MaxPolicyBytes   = 256 * 1024
	MaxRules         = 500
	MaxRequiredCount = 10
	MaxVersionLen    = 64
)

var (
	adrPattern    = regexp.MustCompile(`^\d{4}$`)
	ruleIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$`)
	outcomeRank   = map[string]int{"Block": 3, "Approval": 2, "Warning": 1, "Passed": 0}
	roleRank      = map[string]int{rbac.RoleDeveloper: 1, rbac.RoleReviewer: 2, rbac.RoleAPIAdmin: 3, rbac.RolePlatformAdmin: 4}
	builtinRules  = map[string]Rule{
		"R1": {ID: "R1", Outcome: "Block"},
		"R2": {ID: "R2", Outcome: "Approval", RequiredRole: rbac.RoleReviewer, RequiredCount: 1},
		"R3": {ID: "R3", Outcome: "Approval", RequiredRole: rbac.RoleAPIAdmin, RequiredCount: 1},
		"R4": {ID: "R4", Outcome: "Approval", RequiredRole: rbac.RolePlatformAdmin, RequiredCount: 1},
		"R5": {ID: "R5", Outcome: "Approval", RequiredRole: rbac.RolePlatformAdmin, RequiredCount: 1},
		"R6": {ID: "R6", Outcome: "Warning"},
	}
)

type Rule struct {
	ID            string   `json:"id"`
	AppliesTo     string   `json:"appliesTo,omitempty"`
	Outcome       string   `json:"outcome"`
	RequiredRole  string   `json:"requiredRole,omitempty"`
	RequiredCount int      `json:"requiredCount"`
	Environments  []string `json:"environments,omitempty"`
}

type Decision struct {
	Blocked       bool
	BlockReason   string
	RequiredRole  string
	RequiredCount int
	MatchedRules  []string
}

type Policy struct {
	Version string `json:"version"`
	ADR     string `json:"adr"`
	ADRFile string `json:"adrFile,omitempty"`
	Source  string `json:"source"`
	Rules   []Rule `json:"rules"`
	Hash    string `json:"hash"`
}

type rawRule struct {
	ID            string `yaml:"id"`
	AppliesTo     string `yaml:"appliesTo"`
	Outcome       string `yaml:"outcome"`
	RequiredRole  string `yaml:"requiredRole"`
	RequiredCount *int   `yaml:"requiredCount"`
	Environment   any    `yaml:"environment"`
}

func (p *Policy) Evaluate(env string, ruleHits []string) Decision {
	d := Decision{RequiredRole: rbac.RoleReviewer, RequiredCount: 1}
	if p == nil || len(ruleHits) == 0 {
		return d
	}
	for _, r := range p.Rules {
		if (len(r.Environments) > 0 && !slices.Contains(r.Environments, env)) || (!slices.Contains(ruleHits, r.ID) && (r.AppliesTo == "" || !slices.Contains(ruleHits, r.AppliesTo))) {
			continue
		}
		d.MatchedRules = append(d.MatchedRules, r.ID)
		if r.Outcome == "Block" {
			d.Blocked, d.BlockReason = true, fmt.Sprintf("Blocked by policy rule %s", r.ID)
		} else if r.Outcome == "Approval" {
			if r.RequiredRole != "" && roleRank[r.RequiredRole] > roleRank[d.RequiredRole] {
				d.RequiredRole = r.RequiredRole
			}
			if r.RequiredCount > d.RequiredCount {
				d.RequiredCount = r.RequiredCount
			}
		}
	}
	return d
}

func LoadFromFS(policyFS fs.FS, policyFile string, adrFS fs.FS, source string) (*Policy, error) {
	if policyFS == nil {
		return nil, errors.New("policy filesystem is required")
	}
	data, err := fs.ReadFile(policyFS, policyFile)
	if err != nil {
		return nil, fmt.Errorf("read policy file %q: %w", policyFile, err)
	}
	if source == "" {
		source = "embedded"
	}
	return ParseAndValidate(data, adrFS, source)
}

func LoadFromOSFile(filePath, adrDir string, fallbackAdrFS fs.FS) (*Policy, error) {
	if strings.TrimSpace(filePath) == "" {
		return nil, errors.New("policy file path must not be empty")
	}
	f, err := os.Open(filePath)
	if err != nil {
		return nil, fmt.Errorf("open policy file %q: %w", filePath, err)
	}
	defer func() { _ = f.Close() }()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return nil, fmt.Errorf("invalid policy file %q", filePath)
	}
	data, err := io.ReadAll(io.LimitReader(f, MaxPolicyBytes+1))
	if err != nil {
		return nil, fmt.Errorf("read policy file %q: %w", filePath, err)
	}
	adrFS := fallbackAdrFS
	if strings.TrimSpace(adrDir) != "" {
		adrFS = os.DirFS(filepath.Clean(adrDir))
	}
	return ParseAndValidate(data, adrFS, filePath)
}

func ParseAndValidate(data []byte, adrFS fs.FS, source string) (*Policy, error) {
	if len(data) > MaxPolicyBytes {
		return nil, fmt.Errorf("approval policy exceeds max size (%d bytes)", MaxPolicyBytes)
	}
	if len(bytes.TrimSpace(data)) == 0 {
		return nil, errors.New("approval policy content is empty")
	}
	dec := yaml.NewDecoder(bytes.NewReader(data))
	var doc, extra yaml.Node
	if err := dec.Decode(&doc); err != nil {
		return nil, fmt.Errorf("parse approval policy YAML: %w", err)
	}
	if err := dec.Decode(&extra); err != io.EOF {
		return nil, errors.New("approval policy must contain exactly one YAML document")
	}
	if err := rejectAliases(&doc, 0); err != nil {
		return nil, err
	}
	if doc.Kind != yaml.DocumentNode || len(doc.Content) == 0 || doc.Content[0].Kind != yaml.MappingNode {
		return nil, errors.New("approval policy root must be a YAML mapping")
	}
	root := doc.Content[0]
	for i := 0; i+1 < len(root.Content); i += 2 {
		if k := root.Content[i].Value; k != "version" && k != "adr" && k != "rules" {
			return nil, fmt.Errorf("unknown top-level key %q in approval policy", k)
		}
	}
	var parsed struct {
		Version any       `yaml:"version"`
		ADR     any       `yaml:"adr"`
		Rules   []rawRule `yaml:"rules"`
	}
	if err := root.Decode(&parsed); err != nil {
		return nil, fmt.Errorf("decode approval policy schema: %w", err)
	}
	versionStr, err := normalizeVersion(parsed.Version)
	if err != nil {
		return nil, err
	}
	if len(parsed.Rules) > MaxRules {
		return nil, fmt.Errorf("approval policy exceeds max rules (%d)", MaxRules)
	}
	if parsed.ADR == nil {
		return nil, errors.New("approval policy 'adr' reference is required")
	}
	adrRef := strings.TrimSpace(fmt.Sprint(parsed.ADR))
	if !adrPattern.MatchString(adrRef) {
		return nil, fmt.Errorf("approval policy 'adr' must be a four-digit ADR number, got %q", adrRef)
	}
	adrFile, err := resolveADR(adrFS, adrRef)
	if err != nil {
		return nil, err
	}
	effective := make(map[string]Rule, len(builtinRules)+len(parsed.Rules))
	for id, br := range builtinRules {
		effective[id] = br
	}
	seenIDs := make(map[string]bool, len(parsed.Rules))
	for i, rr := range parsed.Rules {
		if seenIDs[rr.ID] {
			return nil, fmt.Errorf("duplicate policy rule id %q", rr.ID)
		}
		seenIDs[rr.ID] = true
		norm, err := normalizeRule(rr, i)
		if err != nil {
			return nil, err
		}
		effective[norm.ID] = norm
	}
	rules := make([]Rule, 0, len(effective))
	for _, r := range effective {
		rules = append(rules, r)
	}
	sort.Slice(rules, func(i, j int) bool { return rules[i].ID < rules[j].ID })
	b, err := json.Marshal(struct {
		ADR     string `json:"adr,omitempty"`
		Rules   []Rule `json:"rules"`
		Version string `json:"version"`
	}{ADR: adrRef, Rules: rules, Version: versionStr})
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(b)
	return &Policy{Version: versionStr, ADR: adrRef, ADRFile: adrFile, Source: source, Rules: rules, Hash: "sha256:" + hex.EncodeToString(sum[:])}, nil
}

func rejectAliases(node *yaml.Node, depth int) error {
	if node == nil {
		return nil
	}
	if depth > 40 {
		return errors.New("approval policy YAML nesting is too deep")
	}
	if node.Kind == yaml.AliasNode || node.Anchor != "" {
		return errors.New("approval policy YAML anchors and aliases are not allowed")
	}
	for _, c := range node.Content {
		if err := rejectAliases(c, depth+1); err != nil {
			return err
		}
	}
	return nil
}

func normalizeVersion(v any) (string, error) {
	switch val := v.(type) {
	case string:
		if t := strings.TrimSpace(val); t != "" && len(t) <= MaxVersionLen {
			return t, nil
		}
		return "", errors.New("approval policy 'version' must be a non-empty string (max 64 chars)")
	case int:
		if val >= 0 {
			return fmt.Sprintf("%d", val), nil
		}
		return "", errors.New("approval policy 'version' must be non-negative")
	default:
		return "", errors.New("approval policy 'version' is required and must be a string or integer")
	}
}

func normalizeRule(rr rawRule, index int) (Rule, error) {
	if !ruleIDPattern.MatchString(rr.ID) {
		return Rule{}, fmt.Errorf("rules[%d] must have a valid id", index)
	}
	base, isBuiltin := builtinRules[rr.ID]
	if rr.AppliesTo != "" {
		if _, ok := builtinRules[rr.AppliesTo]; !ok || rr.AppliesTo == rr.ID || isBuiltin {
			return Rule{}, fmt.Errorf("policy rule %q has invalid appliesTo %q", rr.ID, rr.AppliesTo)
		}
	} else if !isBuiltin {
		return Rule{}, fmt.Errorf("enterprise rule %q must declare appliesTo", rr.ID)
	}
	outcome := rr.Outcome
	if outcome == "" {
		outcome = map[bool]string{true: base.Outcome, false: "Approval"}[isBuiltin]
	}
	if _, ok := outcomeRank[outcome]; !ok {
		return Rule{}, fmt.Errorf("policy rule %q has invalid outcome %q", rr.ID, outcome)
	}
	if (isBuiltin && outcomeRank[outcome] < outcomeRank[base.Outcome]) || (!isBuiltin && outcome != "Approval") {
		return Rule{}, fmt.Errorf("policy rule %q has disallowed outcome %q", rr.ID, outcome)
	}
	reqApp := outcome == "Approval"
	role, count := rr.RequiredRole, 0
	if role == "" && reqApp && isBuiltin {
		role = base.RequiredRole
	}
	if reqApp {
		if roleRank[role] == 0 || (isBuiltin && base.Outcome == "Approval" && role != base.RequiredRole) {
			return Rule{}, fmt.Errorf("policy rule %q has invalid requiredRole %q", rr.ID, role)
		}
		count = 1
		if rr.RequiredCount != nil {
			count = *rr.RequiredCount
		}
		if count < 1 || count > MaxRequiredCount {
			return Rule{}, fmt.Errorf("policy rule %q requiredCount must be 1..%d", rr.ID, MaxRequiredCount)
		}
	} else if role != "" || (rr.RequiredCount != nil && *rr.RequiredCount != 0) {
		return Rule{}, fmt.Errorf("policy rule %q with outcome %q cannot require role or count", rr.ID, outcome)
	}
	envs, err := normalizeEnvironments(rr.Environment, rr.ID)
	if err != nil {
		return Rule{}, err
	}
	return Rule{ID: rr.ID, AppliesTo: rr.AppliesTo, Outcome: outcome, RequiredRole: role, RequiredCount: count, Environments: envs}, nil
}

func normalizeEnvironments(raw any, ruleID string) ([]string, error) {
	if raw == nil {
		return nil, nil
	}
	var items []string
	switch v := raw.(type) {
	case string:
		items = []string{v}
	case []any:
		if len(v) == 0 {
			return nil, fmt.Errorf("policy rule %q environment list must not be empty", ruleID)
		}
		for _, item := range v {
			s, ok := item.(string)
			if !ok {
				return nil, fmt.Errorf("policy rule %q environment entries must be strings", ruleID)
			}
			items = append(items, s)
		}
	default:
		return nil, fmt.Errorf("policy rule %q environment must be a string or string list", ruleID)
	}
	seen, out := make(map[string]bool, len(items)), make([]string, 0, len(items))
	for _, raw := range items {
		env := environment.Normalize(raw)
		if !environment.Valid(env) {
			return nil, fmt.Errorf("policy rule %q has invalid environment %q", ruleID, raw)
		}
		if !seen[env] {
			seen[env] = true
			out = append(out, env)
		}
	}
	sort.Strings(out)
	return out, nil
}

func resolveADR(adrFS fs.FS, adrRef string) (string, error) {
	if adrFS == nil {
		return "", fmt.Errorf("approval policy references ADR %s, but ADR filesystem is unavailable", adrRef)
	}
	entries, err := fs.ReadDir(adrFS, ".")
	if err != nil {
		return "", fmt.Errorf("read ADR directory: %w", err)
	}
	var matches []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasPrefix(e.Name(), adrRef+"-") && strings.HasSuffix(e.Name(), ".md") {
			matches = append(matches, e.Name())
		}
	}
	if len(matches) != 1 {
		return "", fmt.Errorf("approval policy requires unique ADR %s-*.md document (found %d)", adrRef, len(matches))
	}
	return matches[0], nil
}
