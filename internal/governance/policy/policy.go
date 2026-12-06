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
	"sort"
	"strings"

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

	validEnvs = map[string]bool{
		"dev":  true,
		"test": true,
		"prod": true,
	}

	validOutcomes = map[string]bool{
		"Block":    true,
		"Approval": true,
		"Warning":  true,
		"Passed":   true,
	}

	validRoles = map[string]bool{
		"developer-owner": true,
		"reviewer":        true,
		"api-admin":       true,
		"platform-admin":  true,
	}

	builtinRules = map[string]Rule{
		"R1": {ID: "R1", Outcome: "Block", RequiredCount: 0},
		"R2": {ID: "R2", Outcome: "Approval", RequiredRole: "reviewer", RequiredCount: 1},
		"R3": {ID: "R3", Outcome: "Approval", RequiredRole: "api-admin", RequiredCount: 1},
		"R4": {ID: "R4", Outcome: "Approval", RequiredRole: "platform-admin", RequiredCount: 1},
		"R5": {ID: "R5", Outcome: "Approval", RequiredRole: "platform-admin", RequiredCount: 1},
		"R6": {ID: "R6", Outcome: "Warning", RequiredCount: 0},
	}

	outcomeRank = map[string]int{
		"Block":    3,
		"Approval": 2,
		"Warning":  1,
		"Passed":   0,
	}
)

// Rule defines a normalized approval policy rule.
type Rule struct {
	ID            string   `json:"id"`
	AppliesTo     string   `json:"appliesTo,omitempty"`
	Outcome       string   `json:"outcome"`
	RequiredRole  string   `json:"requiredRole,omitempty"`
	RequiredCount int      `json:"requiredCount"`
	Environments  []string `json:"environments,omitempty"`
}

// Policy represents a validated, canonicalized approval policy.
type Policy struct {
	Version string `json:"version"`
	ADR     string `json:"adr"`
	ADRFile string `json:"adrFile,omitempty"`
	Source  string `json:"source"`
	Rules   []Rule `json:"rules"`
	Hash    string `json:"hash"`
}

type rawPolicy struct {
	Version any       `yaml:"version"`
	ADR     any       `yaml:"adr"`
	Rules   []rawRule `yaml:"rules"`
}

type rawRule struct {
	ID            string `yaml:"id"`
	AppliesTo     string `yaml:"appliesTo"`
	Outcome       string `yaml:"outcome"`
	RequiredRole  string `yaml:"requiredRole"`
	RequiredCount *int   `yaml:"requiredCount"`
	Environment   any    `yaml:"environment"`
}

// LoadFromFS loads and strictly validates a policy YAML file and its ADR reference using io/fs.FS.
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

// LoadFromOSFile loads a policy file from disk and validates its ADR against adrDir or fallbackAdrFS.
func LoadFromOSFile(filePath string, adrDir string, fallbackAdrFS fs.FS) (*Policy, error) {
	if strings.TrimSpace(filePath) == "" {
		return nil, errors.New("policy file path must not be empty")
	}
	info, err := os.Stat(filePath)
	if err != nil {
		return nil, fmt.Errorf("stat policy file %q: %w", filePath, err)
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("policy path %q is not a regular file", filePath)
	}
	if info.Size() > MaxPolicyBytes {
		return nil, fmt.Errorf("policy file exceeds max size (%d > %d bytes)", info.Size(), MaxPolicyBytes)
	}
	data, err := os.ReadFile(filePath)
	if err != nil {
		return nil, fmt.Errorf("read policy file %q: %w", filePath, err)
	}
	var adrFS fs.FS = fallbackAdrFS
	if strings.TrimSpace(adrDir) != "" {
		adrFS = os.DirFS(filepath.Clean(adrDir))
	}
	return ParseAndValidate(data, adrFS, filePath)
}

// ParseAndValidate strictly parses policy YAML, rejects aliases/unknown keys, and verifies ADR presence.
func ParseAndValidate(data []byte, adrFS fs.FS, source string) (*Policy, error) {
	if len(data) > MaxPolicyBytes {
		return nil, fmt.Errorf("approval policy exceeds max size (%d bytes)", MaxPolicyBytes)
	}
	if len(bytes.TrimSpace(data)) == 0 {
		return nil, errors.New("approval policy content is empty")
	}

	dec := yaml.NewDecoder(bytes.NewReader(data))
	var doc yaml.Node
	if err := dec.Decode(&doc); err != nil {
		return nil, fmt.Errorf("parse approval policy YAML: %w", err)
	}
	var extra yaml.Node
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
		key := root.Content[i].Value
		switch key {
		case "version", "adr", "rules":
		default:
			return nil, fmt.Errorf("unknown top-level key %q in approval policy", key)
		}
	}

	var parsed rawPolicy
	decStrict := yaml.NewDecoder(bytes.NewReader(data))
	decStrict.KnownFields(true)
	if err := decStrict.Decode(&parsed); err != nil {
		return nil, fmt.Errorf("decode approval policy schema: %w", err)
	}

	versionStr, err := normalizeVersion(parsed.Version)
	if err != nil {
		return nil, err
	}

	if len(parsed.Rules) > MaxRules {
		return nil, fmt.Errorf("approval policy exceeds max rules (%d)", MaxRules)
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

	var adrRef string
	var adrFile string
	if parsed.ADR != nil {
		adrRef = fmt.Sprint(parsed.ADR)
		if !adrPattern.MatchString(adrRef) {
			return nil, fmt.Errorf("approval policy 'adr' must be a four-digit ADR number, got %q", adrRef)
		}
		matched, err := resolveADR(adrFS, adrRef)
		if err != nil {
			return nil, err
		}
		adrFile = matched
	}

	pol := &Policy{
		Version: versionStr,
		ADR:     adrRef,
		ADRFile: adrFile,
		Source:  source,
		Rules:   rules,
	}
	hash, err := computeHash(pol)
	if err != nil {
		return nil, err
	}
	pol.Hash = hash
	return pol, nil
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
	for _, child := range node.Content {
		if err := rejectAliases(child, depth+1); err != nil {
			return err
		}
	}
	return nil
}

func normalizeVersion(v any) (string, error) {
	switch val := v.(type) {
	case string:
		trimmed := strings.TrimSpace(val)
		if trimmed == "" || len(val) > MaxVersionLen {
			return "", errors.New("approval policy 'version' must be a non-empty string (max 64 chars)")
		}
		return val, nil
	case int:
		if val < 0 {
			return "", errors.New("approval policy 'version' must be non-negative")
		}
		return fmt.Sprintf("%d", val), nil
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
		if _, ok := builtinRules[rr.AppliesTo]; !ok {
			return Rule{}, fmt.Errorf("policy rule %q appliesTo must reference a built-in rule id", rr.ID)
		}
		if rr.AppliesTo == rr.ID {
			return Rule{}, fmt.Errorf("policy rule %q cannot apply to itself", rr.ID)
		}
	}
	if isBuiltin && rr.AppliesTo != "" {
		return Rule{}, fmt.Errorf("built-in rule %q cannot declare appliesTo", rr.ID)
	}
	if !isBuiltin && rr.AppliesTo == "" {
		return Rule{}, fmt.Errorf("enterprise rule %q must declare appliesTo", rr.ID)
	}

	outcome := rr.Outcome
	if outcome == "" {
		if isBuiltin {
			outcome = base.Outcome
		} else {
			outcome = "Approval"
		}
	}
	if !validOutcomes[outcome] {
		return Rule{}, fmt.Errorf("policy rule %q has invalid outcome %q", rr.ID, outcome)
	}
	if isBuiltin && outcomeRank[outcome] < outcomeRank[base.Outcome] {
		return Rule{}, fmt.Errorf("policy rule %q cannot weaken built-in outcome %q to %q", rr.ID, base.Outcome, outcome)
	}
	if !isBuiltin && outcome != "Approval" {
		return Rule{}, fmt.Errorf("enterprise rule %q must have outcome 'Approval'", rr.ID)
	}

	requiresApproval := outcome == "Approval"
	role := rr.RequiredRole
	if role == "" && requiresApproval && isBuiltin {
		role = base.RequiredRole
	}
	if requiresApproval {
		if !validRoles[role] {
			return Rule{}, fmt.Errorf("policy rule %q has invalid requiredRole %q", rr.ID, role)
		}
		if isBuiltin && base.Outcome == "Approval" && role != base.RequiredRole {
			return Rule{}, fmt.Errorf("policy rule %q cannot change built-in approver role %q", rr.ID, base.RequiredRole)
		}
	} else if role != "" {
		return Rule{}, fmt.Errorf("policy rule %q with outcome %q cannot require a role", rr.ID, outcome)
	}

	count := 0
	if requiresApproval {
		count = 1
		if rr.RequiredCount != nil {
			count = *rr.RequiredCount
		}
		if count < 1 || count > MaxRequiredCount {
			return Rule{}, fmt.Errorf("policy rule %q requiredCount must be 1..%d", rr.ID, MaxRequiredCount)
		}
	} else if rr.RequiredCount != nil && *rr.RequiredCount != 0 {
		return Rule{}, fmt.Errorf("policy rule %q with outcome %q cannot require an approval count", rr.ID, outcome)
	}

	envs, err := normalizeEnvironments(rr.Environment, rr.ID)
	if err != nil {
		return Rule{}, err
	}

	return Rule{
		ID:            rr.ID,
		AppliesTo:     rr.AppliesTo,
		Outcome:       outcome,
		RequiredRole:  role,
		RequiredCount: count,
		Environments:  envs,
	}, nil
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
	seen := make(map[string]bool, len(items))
	out := make([]string, 0, len(items))
	for _, env := range items {
		if !validEnvs[env] {
			return nil, fmt.Errorf("policy rule %q has invalid environment %q", ruleID, env)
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
	prefix := adrRef + "-"
	for _, entry := range entries {
		if !entry.IsDir() && strings.HasPrefix(entry.Name(), prefix) && strings.HasSuffix(entry.Name(), ".md") {
			return entry.Name(), nil
		}
	}
	return "", fmt.Errorf("approval policy references ADR %s, but no matching %s-*.md document exists", adrRef, adrRef)
}

func computeHash(pol *Policy) (string, error) {
	type canonicalPayload struct {
		ADR     string `json:"adr,omitempty"`
		Rules   []Rule `json:"rules"`
		Version string `json:"version"`
	}
	b, err := json.Marshal(canonicalPayload{
		ADR:     pol.ADR,
		Rules:   pol.Rules,
		Version: pol.Version,
	})
	if err != nil {
		return "", fmt.Errorf("marshal canonical policy: %w", err)
	}
	sum := sha256.Sum256(b)
	return "sha256:" + hex.EncodeToString(sum[:]), nil
}
