package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/bastionsql/bastionsql/internal/store/audit"
)

// DomainEvent represents a typed cluster-wide invalidation or audit event.
type DomainEvent struct {
	Type        string         `json:"type"`
	APIID       string         `json:"apiId,omitempty"`
	ConsumerID  string         `json:"consumerId,omitempty"`
	Environment string         `json:"environment,omitempty"`
	Payload     map[string]any `json:"payload,omitempty"`
	EmittedAt   time.Time      `json:"emittedAt"`
}

// EventBus distributes DomainEvents locally or across instances (PG LISTEN/NOTIFY).
type EventBus interface {
	Publish(ctx context.Context, ev DomainEvent) error
	Subscribe(ctx context.Context) (<-chan DomainEvent, error)
	Close() error
}

// DatasourceRecord stores encrypted datasource metadata in the Store.
type DatasourceRecord struct {
	ID                  string    `json:"id"`
	Name                string    `json:"name"`
	Dialect             string    `json:"dialect"`
	Environment         string    `json:"environment"`
	EncryptedConnection string    `json:"-"`
	Status              string    `json:"status"`
	OwnerTeam           string    `json:"ownerTeam,omitempty"`
	CreatedAt           time.Time `json:"createdAt"`
	UpdatedAt           time.Time `json:"updatedAt"`
}

// DatasourceConnection holds decrypted connection attributes (never logged or returned to untrusted callers).
type DatasourceConnection struct {
	ConnectionString string         `json:"connectionString,omitempty"`
	Host             string         `json:"host,omitempty"`
	Port             int            `json:"port,omitempty"`
	Database         string         `json:"database,omitempty"`
	User             string         `json:"user,omitempty"`
	Password         string         `json:"password,omitempty"`
	SSL              *DatasourceSSL `json:"ssl,omitempty"`
	RawPath          string         `json:"path,omitempty"` // Used by demo/local SQLite datasources
}

type DatasourceSSL struct {
	Enabled            bool   `json:"enabled,omitempty"`
	Mode               string `json:"mode,omitempty"`
	CA                 string `json:"ca,omitempty"`
	Cert               string `json:"cert,omitempty"`
	Key                string `json:"key,omitempty"`
	ServerName         string `json:"servername,omitempty"`
	RejectUnauthorized *bool  `json:"rejectUnauthorized,omitempty"`
}

// APIRecord represents top-level API metadata.
type APIRecord struct {
	ID              string    `json:"id"`
	Name            string    `json:"name"`
	OwnerTeam       string    `json:"ownerTeam,omitempty"`
	OwnerID         string    `json:"ownerId,omitempty"`
	ActiveReleaseNo int       `json:"activeReleaseNo"`
	AcceptanceCases string    `json:"acceptanceCasesJson"`
	CreatedAt       time.Time `json:"createdAt"`
	UpdatedAt       time.Time `json:"updatedAt"`
}

// ReleaseRecord represents an immutable numbered release for an API in an environment.
type ReleaseRecord struct {
	APIID          string          `json:"apiId"`
	ReleaseNo      int             `json:"releaseNo"`
	Environment    string          `json:"environment"`
	CandidateID    string          `json:"candidateId,omitempty"`
	DefinitionJSON json.RawMessage `json:"definition"`
	DefinitionHash string          `json:"definitionHash"`
	CreatedBy      string          `json:"createdBy"`
	CreatedAt      time.Time       `json:"createdAt"`
}

// ConsumerRecord represents an API consumer (AI Agent or internal application).
type ConsumerRecord struct {
	ID        string     `json:"id"`
	Name      string     `json:"name"`
	Kind      string     `json:"kind"`
	Team      string     `json:"team,omitempty"`
	Status    string     `json:"status"`
	RevokedAt *time.Time `json:"revokedAt,omitempty"`
	CreatedAt time.Time  `json:"createdAt"`
	UpdatedAt time.Time  `json:"updatedAt"`
}

// ConsumerCredentialRecord holds a hashed bsql_c_* consumer secret.
type ConsumerCredentialRecord struct {
	ID         string     `json:"id"`
	ConsumerID string     `json:"consumerId"`
	Name       string     `json:"name"`
	Prefix     string     `json:"prefix"`
	SecretHash string     `json:"-"`
	RevokedAt  *time.Time `json:"revokedAt,omitempty"`
	ExpiresAt  *time.Time `json:"expiresAt,omitempty"`
	CreatedAt  time.Time  `json:"createdAt"`
}

// AccountRecord represents a human user or service identity (including OBO end-users).
type AccountRecord struct {
	ID           string    `json:"id"`
	Name         string    `json:"name"`
	Kind         string    `json:"kind"`
	Roles        []string  `json:"roles"`
	Team         string    `json:"team,omitempty"`
	Department   string    `json:"department,omitempty"`
	Region       string    `json:"region,omitempty"`
	Status       string    `json:"status"`
	PasswordHash string    `json:"-"`
	CreatedAt    time.Time `json:"createdAt"`
	UpdatedAt    time.Time `json:"updatedAt"`
}

// AuthorTokenRecord holds a hashed bsql_a_* author/delegated user token.
type AuthorTokenRecord struct {
	ID        string     `json:"id"`
	AccountID string     `json:"accountId"`
	Name      string     `json:"name"`
	Prefix    string     `json:"prefix"`
	TokenHash string     `json:"-"`
	RevokedAt *time.Time `json:"revokedAt,omitempty"`
	ExpiresAt *time.Time `json:"expiresAt,omitempty"`
	CreatedAt time.Time  `json:"createdAt"`
}

// AccessBindingRecord grants a consumer permission to execute one API in one environment.
type AccessBindingRecord struct {
	ID              string     `json:"id"`
	ConsumerID      string     `json:"consumerId"`
	APIID           string     `json:"apiId"`
	Environment     string     `json:"environment"`
	AllowedFields   []string   `json:"allowedFields"`
	RateLimitPerMin int        `json:"rateLimitPerMin"`
	ApprovedBy      string     `json:"approvedBy"`
	RevokedAt       *time.Time `json:"revokedAt,omitempty"`
	ExpiresAt       *time.Time `json:"expiresAt,omitempty"`
	CreatedAt       time.Time  `json:"createdAt"`
}

type BindingFilter struct {
	ConsumerID  string
	APIID       string
	Environment string
}

// WriteTicketRecord represents an approved batch write authorization ticket (bsql_wtk_*).
type WriteTicketRecord struct {
	ID               string     `json:"id"`
	APIID            string     `json:"apiId"`
	Environment      string     `json:"environment"`
	MaxEstimatedRows int        `json:"maxEstimatedRows"`
	RequestedBy      string     `json:"requestedBy"`
	ApprovedBy       string     `json:"approvedBy"`
	Reason           string     `json:"reason"`
	ExpiresAt        *time.Time `json:"expiresAt,omitempty"`
	ConsumedAt       *time.Time `json:"consumedAt,omitempty"`
	CreatedAt        time.Time  `json:"createdAt"`
}

// InvocationRecord logs one API consumption or debug invocation (never stores result data or credentials).
type InvocationRecord struct {
	ID             string    `json:"id"`
	ConsumerID     string    `json:"consumerId,omitempty"`
	BindingID      string    `json:"bindingId,omitempty"`
	APIID          string    `json:"apiId"`
	ReleaseNo      int       `json:"releaseNo"`
	Environment    string    `json:"environment"`
	Channel        string    `json:"channel"`
	Outcome        string    `json:"outcome"`
	ErrorCode      string    `json:"errorCode,omitempty"`
	DurationMs     int       `json:"durationMs"`
	RowCount       int       `json:"rowCount"`
	ReturnedFields []string  `json:"returnedFields"`
	ParamHash      string    `json:"paramHash"`
	TraceID        string    `json:"traceId"`
	CreatedAt      time.Time `json:"createdAt"`
}

// Store defines the metadata persistence boundary shared by SQLite and PostgreSQL 16 backends.
type Store interface {
	Dialect() string
	Ping(ctx context.Context) error
	Close() error

	UpsertDatasource(ctx context.Context, rec DatasourceRecord, conn DatasourceConnection) error
	GetDatasource(ctx context.Context, id string) (*DatasourceRecord, *DatasourceConnection, error)
	ListDatasources(ctx context.Context) ([]DatasourceRecord, error)

	UpsertAPI(ctx context.Context, api APIRecord) error
	GetAPI(ctx context.Context, id string) (*APIRecord, error)

	CreateRelease(ctx context.Context, rel ReleaseRecord) error
	GetActiveRelease(ctx context.Context, apiID, env string) (*ReleaseRecord, error)
	ListActiveReleases(ctx context.Context) ([]ReleaseRecord, error)

	UpsertConsumer(ctx context.Context, c ConsumerRecord) error
	GetConsumer(ctx context.Context, id string) (*ConsumerRecord, error)
	CreateConsumerCredential(ctx context.Context, cred ConsumerCredentialRecord) error
	AuthenticateConsumerBySecretHash(ctx context.Context, secretHash string) (*ConsumerRecord, error)

	UpsertAccount(ctx context.Context, acc AccountRecord) error
	GetAccount(ctx context.Context, id string) (*AccountRecord, error)
	CreateAuthorToken(ctx context.Context, tok AuthorTokenRecord) error
	AuthenticateAuthorByTokenHash(ctx context.Context, tokenHash string) (*AccountRecord, error)

	UpsertBinding(ctx context.Context, b AccessBindingRecord) error
	GetBinding(ctx context.Context, consumerID, apiID, env string) (*AccessBindingRecord, error)
	ListBindings(ctx context.Context, filter BindingFilter) ([]AccessBindingRecord, error)

	CreateWriteTicket(ctx context.Context, ticket WriteTicketRecord) error
	GetWriteTicket(ctx context.Context, id string) (*WriteTicketRecord, error)
	ConsumeWriteTicket(ctx context.Context, id string) error

	RecordInvocation(ctx context.Context, inv InvocationRecord) error
	ListInvocations(ctx context.Context, apiID string, limit int) ([]InvocationRecord, error)

	AppendAudit(ctx context.Context, ev audit.Event) (audit.Event, error)
	ListAuditEvents(ctx context.Context, limit int) ([]audit.Event, error)
	VerifyAuditChain(ctx context.Context) error

	EventBus() EventBus
}
