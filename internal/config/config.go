package config

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"strconv"
	"strings"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/text"
)

const (
	RoleAll     = "all"
	RoleControl = "control"
	RoleData    = "data"
)

type Config struct {
	Mode, Role, ListenAddr, StoreDialect, StoreDSN, PGURL, PGSchema string
	MasterKey, MasterKeyID, PreviousMasterKey, PreviousKeyID        string
	KeyProvider                                                     string
	VaultAddr, VaultToken, VaultNamespace, VaultTransitKey          string
	VaultCiphertext, PreviousVaultCiphertext, VaultCACert           string
	AWSRegion, AWSKMSKeyID, AWSKMSCiphertext, AWSKMSEndpoint        string
	PreviousAWSKMSCiphertext                                        string
	AWSAccessKeyID, AWSSecretAccessKey, AWSSessionToken             string
	AuditHMACKey, ParamHashKey, ApprovalPolicyFile, AdrDir          string
	OAuthSigningKey, PreviousOAuthSigningKey                        string
	DataPlaneURL, ControlPlaneURL, OTLPEndpoint, CORSOrigins        string
	// OTLPHeaders are extra OTLP export headers in OTEL_EXPORTER_OTLP_HEADERS
	// format (k=v,k2=v2), e.g. collector authentication.
	OTLPHeaders                                            string
	PublicBaseURL                                          string
	SMTPAddr, SMTPUsername, SMTPPassword, SMTPFrom         string
	NotifyEmails, NotifyEvents                             []string
	TLSCertFile, TLSKeyFile                                string
	InvocationRetentionDays                                int
	AuditCheckpointFile                                    string
	AuditCheckpointURL, AuditCheckpointToken               string
	RedisURL                                               string
	PythonBin                                              string
	PythonSidecarURL, PythonSidecarToken                   string
	PythonTransformEnabled, PythonAllowLocal               bool
	OIDCJWKSURL, OIDCIssuer, OIDCAudience                  string
	OIDCDeptClaim, OIDCRegionClaim                         string
	OIDCClientID, OIDCClientSecret                         string
	OIDCAuthURL, OIDCTokenURL, OIDCRedirectURL, OIDCScopes string
	OIDCGroupClaim, OIDCGroupRoleMap                       string
	SCIMToken, SCIMGroupRoleMap                            string
	AllowedHosts                                           []string
	AllowPrivateIP, AllowSelfApproval, TrustProxy          bool
	AllowEphemeralKeys                                     bool

	BootstrapAdminUsername, BootstrapAdminName, BootstrapAdminPassword string
}

func LoadFromEnv() Config {
	cfg := Config{
		Mode: firstEnv("BASTION_MODE", "server"), Role: NormalizeRole(firstEnv("BASTION_ROLE", RoleAll)),
		ListenAddr: firstEnv("BASTION_LISTEN_ADDR", "127.0.0.1:4174"), StoreDialect: strings.ToLower(firstEnv("BASTION_STORE_DIALECT", "sqlite")),
		StoreDSN: firstEnv("BASTION_STORE_DSN", "bastionsql-meta.db"), PGURL: os.Getenv("BASTION_PG_URL"), PGSchema: os.Getenv("BASTION_PG_SCHEMA"),
		MasterKey: firstEnv("BASTION_MASTER_KEY", os.Getenv("BASTION_SECRET_KEY")), MasterKeyID: firstEnv("BASTION_MASTER_KEY_ID", "k1"),
		PreviousMasterKey: os.Getenv("BASTION_PREVIOUS_MASTER_KEY"), PreviousKeyID: os.Getenv("BASTION_PREVIOUS_KEY_ID"),
		KeyProvider:              strings.ToLower(firstEnv("BASTION_KEY_PROVIDER", "env")),
		VaultAddr:                os.Getenv("BASTION_VAULT_ADDR"),
		VaultToken:               os.Getenv("BASTION_VAULT_TOKEN"),
		VaultNamespace:           os.Getenv("BASTION_VAULT_NAMESPACE"),
		VaultTransitKey:          os.Getenv("BASTION_VAULT_TRANSIT_KEY"),
		VaultCiphertext:          os.Getenv("BASTION_VAULT_CIPHERTEXT"),
		PreviousVaultCiphertext:  os.Getenv("BASTION_VAULT_PREVIOUS_CIPHERTEXT"),
		VaultCACert:              os.Getenv("BASTION_VAULT_CACERT"),
		AWSRegion:                os.Getenv("BASTION_AWS_REGION"),
		AWSKMSEndpoint:           os.Getenv("BASTION_AWS_KMS_ENDPOINT"),
		AWSKMSKeyID:              os.Getenv("BASTION_AWS_KMS_KEY_ID"),
		AWSKMSCiphertext:         os.Getenv("BASTION_AWS_KMS_CIPHERTEXT"),
		PreviousAWSKMSCiphertext: os.Getenv("BASTION_AWS_KMS_PREVIOUS_CIPHERTEXT"),
		AWSAccessKeyID:           os.Getenv("BASTION_AWS_ACCESS_KEY_ID"),
		AWSSecretAccessKey:       os.Getenv("BASTION_AWS_SECRET_ACCESS_KEY"),
		AWSSessionToken:          os.Getenv("BASTION_AWS_SESSION_TOKEN"),
		AuditHMACKey:             firstEnv("BASTION_AUDIT_HMAC_KEY", os.Getenv("BASTION_SECRET_KEY")), ParamHashKey: os.Getenv("BASTION_PARAM_HASH_KEY"),
		ApprovalPolicyFile: os.Getenv("BASTION_APPROVAL_POLICY_FILE"), AdrDir: os.Getenv("BASTION_ADR_DIR"),
		DataPlaneURL: os.Getenv("BASTION_DATA_PLANE_URL"), ControlPlaneURL: os.Getenv("BASTION_CONTROL_PLANE_URL"), OTLPEndpoint: os.Getenv("BASTION_OTLP_ENDPOINT"), OTLPHeaders: text.FirstNonEmpty(os.Getenv("BASTION_OTLP_HEADERS"), os.Getenv("OTEL_EXPORTER_OTLP_HEADERS")),
		PublicBaseURL:           os.Getenv("BASTION_PUBLIC_BASE_URL"),
		SMTPAddr:                os.Getenv("BASTION_SMTP_ADDR"),
		SMTPUsername:            os.Getenv("BASTION_SMTP_USERNAME"),
		SMTPPassword:            os.Getenv("BASTION_SMTP_PASSWORD"),
		SMTPFrom:                os.Getenv("BASTION_SMTP_FROM"),
		NotifyEmails:            text.SplitCSV(os.Getenv("BASTION_NOTIFY_EMAILS")),
		NotifyEvents:            text.SplitCSV(firstEnv("BASTION_NOTIFY_EVENTS", "candidate.*,access_request.*,grant.expiring,write_ticket.*,rate_limit.*")),
		CORSOrigins:             os.Getenv("BASTION_CORS_ORIGINS"),
		TLSCertFile:             os.Getenv("BASTION_TLS_CERT_FILE"),
		TLSKeyFile:              os.Getenv("BASTION_TLS_KEY_FILE"),
		InvocationRetentionDays: envInt("BASTION_INVOCATION_RETENTION_DAYS", 90),
		AuditCheckpointFile:     os.Getenv("BASTION_AUDIT_CHECKPOINT_FILE"),
		AuditCheckpointURL:      os.Getenv("BASTION_AUDIT_CHECKPOINT_URL"),
		AuditCheckpointToken:    os.Getenv("BASTION_AUDIT_CHECKPOINT_TOKEN"),
		RedisURL:                os.Getenv("BASTION_REDIS_URL"),
		PythonBin:               os.Getenv("BASTION_PYTHON_BIN"),
		PythonSidecarURL:        os.Getenv("BASTION_PYTHON_SIDECAR_URL"),
		PythonSidecarToken:      os.Getenv("BASTION_PYTHON_SIDECAR_TOKEN"),
		PythonTransformEnabled:  envBool("BASTION_PYTHON_TRANSFORM_ENABLED"),
		PythonAllowLocal:        envBool("BASTION_PYTHON_ALLOW_LOCAL"),
		OIDCJWKSURL:             os.Getenv("BASTION_OIDC_JWKS_URL"), OIDCIssuer: os.Getenv("BASTION_OIDC_ISSUER"), OIDCAudience: os.Getenv("BASTION_OIDC_AUDIENCE"),
		OIDCDeptClaim: firstEnv("BASTION_OIDC_DEPT_CLAIM", "department"), OIDCRegionClaim: firstEnv("BASTION_OIDC_REGION_CLAIM", "region"),
		OIDCClientID: os.Getenv("BASTION_OIDC_CLIENT_ID"), OIDCClientSecret: os.Getenv("BASTION_OIDC_CLIENT_SECRET"),
		OIDCAuthURL: os.Getenv("BASTION_OIDC_AUTH_URL"), OIDCTokenURL: os.Getenv("BASTION_OIDC_TOKEN_URL"),
		OIDCRedirectURL: os.Getenv("BASTION_OIDC_REDIRECT_URL"), OIDCScopes: firstEnv("BASTION_OIDC_SCOPES", "openid profile email"),
		OIDCGroupClaim: firstEnv("BASTION_OIDC_GROUP_CLAIM", "groups"), OIDCGroupRoleMap: os.Getenv("BASTION_OIDC_GROUP_ROLE_MAP"),
		SCIMToken: os.Getenv("BASTION_SCIM_TOKEN"), SCIMGroupRoleMap: os.Getenv("BASTION_SCIM_GROUP_ROLE_MAP"),
		AllowedHosts:   text.SplitCSV(os.Getenv("BASTION_ALLOWED_HOSTS")),
		AllowPrivateIP: envBool("BASTION_ALLOW_PRIVATE_IP"), AllowSelfApproval: envBool("BASTION_ALLOW_SELF_APPROVAL"), TrustProxy: envBool("BASTION_TRUST_PROXY"), AllowEphemeralKeys: envBool("BASTION_ALLOW_EPHEMERAL_KEYS"),
		BootstrapAdminUsername: firstEnv("BASTION_BOOTSTRAP_ADMIN_USERNAME", "admin"),
		BootstrapAdminName:     firstEnv("BASTION_BOOTSTRAP_ADMIN_NAME", "Platform Administrator"),
		BootstrapAdminPassword: os.Getenv("BASTION_BOOTSTRAP_ADMIN_PASSWORD"),
	}
	if cfg.PGURL != "" && os.Getenv("BASTION_STORE_DIALECT") == "" {
		cfg.StoreDialect = "postgresql"
	}
	return cfg
}

func deriveSubkeyHex(masterKey, label string) string {
	mac := hmac.New(sha256.New, []byte(masterKey))
	mac.Write([]byte("bastionsql:kdf:" + label))
	return hex.EncodeToString(mac.Sum(nil))
}

// EnsureEphemeralKeys fills in the master key and derived subkeys. Without a
// configured master key it fails closed in every mode; only an explicit
// opt-in (AllowEphemeralKeys, from BASTION_ALLOW_EPHEMERAL_KEYS or set
// directly by `bastionsql demo`) generates a random per-process key.
func (c *Config) EnsureEphemeralKeys() error {
	var err error
	if strings.TrimSpace(c.MasterKey) == "" {
		if !c.AllowEphemeralKeys {
			return errors.New("BASTION_MASTER_KEY is required (set BASTION_MASTER_KEY or BASTION_ALLOW_EPHEMERAL_KEYS=true for dev)")
		}
		if c.MasterKey, err = randomSecretHex(32); err != nil {
			return err
		}
	}
	if strings.TrimSpace(c.AuditHMACKey) == "" {
		c.AuditHMACKey = deriveSubkeyHex(c.MasterKey, "audit-hmac-v1")
	}
	if strings.TrimSpace(c.ParamHashKey) == "" {
		c.ParamHashKey = deriveSubkeyHex(c.MasterKey, "param-hash-v1")
	}
	if strings.TrimSpace(c.OAuthSigningKey) == "" {
		c.OAuthSigningKey = deriveSubkeyHex(c.MasterKey, "oauth-signing-v2")
	}
	if strings.TrimSpace(c.PreviousMasterKey) != "" && strings.TrimSpace(c.PreviousOAuthSigningKey) == "" {
		c.PreviousOAuthSigningKey = deriveSubkeyHex(c.PreviousMasterKey, "oauth-signing-v2")
	}
	return nil
}

func NormalizeRole(r string) string {
	switch strings.ToLower(strings.TrimSpace(r)) {
	case RoleControl, RoleData:
		return strings.ToLower(strings.TrimSpace(r))
	default:
		return RoleAll
	}
}
func firstEnv(key, fb string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fb
}
func envBool(key string) bool {
	v := strings.TrimSpace(strings.ToLower(os.Getenv(key)))
	return v == "1" || v == "true" || v == "yes"
}

func envInt(key string, fallback int) int {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback
	}
	n, err := strconv.Atoi(raw)
	if err != nil {
		return fallback
	}
	return n
}
func randomSecretHex(n int) (string, error) {
	b := make([]byte, n)
	_, err := rand.Read(b)
	return hex.EncodeToString(b), err
}
