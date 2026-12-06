package config

import (
	"crypto/rand"
	"encoding/hex"
	"os"
	"strings"
)

// Role constants defining Control Plane / Data Plane separation.
const (
	RoleAll     = "all"
	RoleControl = "control"
	RoleData    = "data"
)

// Config centralizes BastionSQL server and CLI runtime settings.
type Config struct {
	Mode               string
	Role               string
	ListenAddr         string
	StoreDialect       string // "sqlite" | "postgresql"
	StoreDSN           string // SQLite path or ":memory:"
	PGURL              string // PostgreSQL connection URL
	PGSchema           string
	MasterKey          string
	MasterKeyID        string
	PreviousMasterKey  string
	PreviousKeyID      string
	AuditHMACKey       string
	ParamHashKey       string
	ApprovalPolicyFile string
	AdrDir             string
	DataPlaneURL       string
	OTLPEndpoint       string
	AllowPrivateIP     bool
	AllowSelfApproval  bool
}

// LoadFromEnv loads configuration from BASTION_* environment variables with secure defaults.
func LoadFromEnv() Config {
	cfg := Config{
		Mode:               firstEnv("BASTION_MODE", "server"),
		Role:               NormalizeRole(firstEnv("BASTION_ROLE", RoleAll)),
		ListenAddr:         firstEnv("BASTION_LISTEN_ADDR", "127.0.0.1:4174"),
		StoreDialect:       strings.ToLower(firstEnv("BASTION_STORE_DIALECT", "sqlite")),
		StoreDSN:           firstEnv("BASTION_STORE_DSN", "bastionsql-meta.db"),
		PGURL:              os.Getenv("BASTION_PG_URL"),
		PGSchema:           os.Getenv("BASTION_PG_SCHEMA"),
		MasterKey:          firstEnv("BASTION_MASTER_KEY", os.Getenv("BASTION_SECRET_KEY")),
		MasterKeyID:        firstEnv("BASTION_MASTER_KEY_ID", "k1"),
		PreviousMasterKey:  os.Getenv("BASTION_PREVIOUS_MASTER_KEY"),
		PreviousKeyID:      os.Getenv("BASTION_PREVIOUS_KEY_ID"),
		AuditHMACKey:       firstEnv("BASTION_AUDIT_HMAC_KEY", os.Getenv("BASTION_SECRET_KEY")),
		ParamHashKey:       firstEnv("BASTION_PARAM_HASH_KEY", ""),
		ApprovalPolicyFile: os.Getenv("BASTION_APPROVAL_POLICY_FILE"),
		AdrDir:             os.Getenv("BASTION_ADR_DIR"),
		DataPlaneURL:       os.Getenv("BASTION_DATA_PLANE_URL"),
		OTLPEndpoint:       os.Getenv("BASTION_OTLP_ENDPOINT"),
		AllowPrivateIP:     envBool("BASTION_ALLOW_PRIVATE_IP", false),
		AllowSelfApproval:  envBool("BASTION_ALLOW_SELF_APPROVAL", false),
	}
	if cfg.PGURL != "" && os.Getenv("BASTION_STORE_DIALECT") == "" {
		cfg.StoreDialect = "postgresql"
	}
	return cfg
}

// EnsureEphemeralKeys populates missing encryption/HMAC keys for zero-config demo/dev runs.
func (c *Config) EnsureEphemeralKeys() error {
	if strings.TrimSpace(c.MasterKey) == "" {
		k, err := randomSecretHex(32)
		if err != nil {
			return err
		}
		c.MasterKey = k
	}
	if strings.TrimSpace(c.AuditHMACKey) == "" {
		c.AuditHMACKey = c.MasterKey
	}
	if strings.TrimSpace(c.ParamHashKey) == "" {
		k, err := randomSecretHex(16)
		if err != nil {
			return err
		}
		c.ParamHashKey = k
	}
	return nil
}

func NormalizeRole(r string) string {
	switch strings.ToLower(strings.TrimSpace(r)) {
	case RoleControl:
		return RoleControl
	case RoleData:
		return RoleData
	default:
		return RoleAll
	}
}

func firstEnv(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func envBool(key string, fallback bool) bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv(key)))
	if v == "" {
		return fallback
	}
	return v == "1" || v == "true" || v == "yes"
}

func randomSecretHex(nBytes int) (string, error) {
	b := make([]byte, nBytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}
