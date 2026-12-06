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
	ConnectionString string            `json:"connectionString,omitempty"`
	Host             string            `json:"host,omitempty"`
	Port             int               `json:"port,omitempty"`
	Database         string            `json:"database,omitempty"`
	User             string            `json:"user,omitempty"`
	Password         string            `json:"password,omitempty"`
	SSL              *DatasourceSSL    `json:"ssl,omitempty"`
	RawPath          string            `json:"path,omitempty"` // Used by demo/local SQLite datasources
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

	AppendAudit(ctx context.Context, ev audit.Event) (audit.Event, error)
	ListAuditEvents(ctx context.Context, limit int) ([]audit.Event, error)
	VerifyAuditChain(ctx context.Context) error

	EventBus() EventBus
}
