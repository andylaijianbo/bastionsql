package audit

import (
	"encoding/json"
	"fmt"
	"time"

	"github.com/bastionsql/bastionsql/internal/kernel/hash"
)

const (
	GenesisHash     = "genesis"
	TimestampFormat = "2006-01-02T15:04:05.000000Z"
)

// Event is a single tamper-evident audit entry in the HMAC hash chain.
type Event struct {
	Seq          int64  `json:"seq"`
	EventID      string `json:"eventId"`
	ActorID      string `json:"actorId"`
	Action       string `json:"action"`
	ResourceType string `json:"resourceType"`
	ResourceID   string `json:"resourceId"`
	Summary      string `json:"summary"`
	MetadataJSON string `json:"metadataJson"`
	PrevHash     string `json:"prevHash"`
	EventHash    string `json:"eventHash"`
	CreatedAt    string `json:"createdAt"`
}

// ComputeEventHash deterministically calculates the HMAC-SHA256 link for ev.
func ComputeEventHash(ev Event, hmacKey []byte) (string, error) {
	if len(hmacKey) == 0 {
		return "", fmt.Errorf("audit hmac key is required")
	}
	var metaObj any = map[string]any{}
	if ev.MetadataJSON != "" {
		if err := json.Unmarshal([]byte(ev.MetadataJSON), &metaObj); err != nil {
			metaObj = ev.MetadataJSON
		}
	}
	createdAt := ev.CreatedAt
	if ts, err := time.Parse(time.RFC3339Nano, createdAt); err == nil {
		createdAt = ts.UTC().Format(TimestampFormat)
	}
	payload, err := hash.CanonicalJSON(map[string]any{
		"seq":          ev.Seq,
		"eventId":      ev.EventID,
		"actorId":      ev.ActorID,
		"action":       ev.Action,
		"resourceType": ev.ResourceType,
		"resourceId":   ev.ResourceID,
		"summary":      ev.Summary,
		"metadata":     metaObj,
		"prevHash":     ev.PrevHash,
		"createdAt":    createdAt,
	})
	if err != nil {
		return "", err
	}
	return "hmac-sha256:" + hash.HMACSHA256Hex(hmacKey, payload), nil
}

// VerifyChain validates sequential linkage and HMAC integrity across events.
func VerifyChain(events []Event, hmacKey []byte) error {
	if len(hmacKey) == 0 {
		return fmt.Errorf("audit hmac key is required")
	}
	expectedPrev := GenesisHash
	for i, ev := range events {
		if ev.PrevHash != expectedPrev {
			return fmt.Errorf("audit chain break at index %d (seq %d): expected prevHash %q, got %q", i, ev.Seq, expectedPrev, ev.PrevHash)
		}
		expectedHash, err := ComputeEventHash(ev, hmacKey)
		if err != nil {
			return fmt.Errorf("compute hash at index %d: %w", i, err)
		}
		if !hash.ConstantTimeEqual(ev.EventHash, expectedHash) {
			return fmt.Errorf("audit chain tamper detected at index %d (seq %d)", i, ev.Seq)
		}
		expectedPrev = ev.EventHash
	}
	return nil
}
