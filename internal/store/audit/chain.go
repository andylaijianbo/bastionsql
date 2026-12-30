package audit

import (
	"bytes"
	"encoding/json"
	"fmt"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
)

const (
	GenesisHash     = "genesis"
	TimestampFormat = "2006-01-02T15:04:05.000000Z"
)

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

func ComputeEventHash(ev Event, hmacKey []byte) (string, error) {
	var metaObj any = map[string]any{}
	if ev.MetadataJSON != "" {
		dec := json.NewDecoder(bytes.NewBufferString(ev.MetadataJSON))
		dec.UseNumber()
		if dec.Decode(&metaObj) != nil {
			metaObj = ev.MetadataJSON
		}
	}
	return ComputeEventHashWithMeta(ev, metaObj, hmacKey)
}

// ComputeEventHashWithMeta computes the HMAC-SHA256 hash using an already-decoded
// metadata value, avoiding a redundant JSON round-trip on the write path.
func ComputeEventHashWithMeta(ev Event, metaObj any, hmacKey []byte) (string, error) {
	if len(hmacKey) == 0 {
		return "", fmt.Errorf("audit hmac key is required")
	}
	createdAt := ev.CreatedAt
	if ts, err := time.Parse(time.RFC3339Nano, createdAt); err == nil {
		createdAt = ts.UTC().Format(TimestampFormat)
	}
	payload, err := hash.CanonicalJSON(map[string]any{
		"seq": ev.Seq, "eventId": ev.EventID, "actorId": ev.ActorID, "action": ev.Action,
		"resourceType": ev.ResourceType, "resourceId": ev.ResourceID, "summary": ev.Summary,
		"metadata": metaObj, "prevHash": ev.PrevHash, "createdAt": createdAt,
	})
	if err != nil {
		return "", err
	}
	return "hmac-sha256:" + hash.HMACSHA256Hex(hmacKey, payload), nil
}

type ChainVerifier struct {
	hmacKey      []byte
	expectedSeq  int64
	expectedPrev string
}

func NewChainVerifier(hmacKey []byte) (*ChainVerifier, error) {
	if len(hmacKey) == 0 {
		return nil, fmt.Errorf("audit hmac key is required")
	}
	return &ChainVerifier{hmacKey: hmacKey, expectedSeq: 1, expectedPrev: GenesisHash}, nil
}

func (v *ChainVerifier) Step(ev Event) error {
	if ev.Seq != v.expectedSeq || ev.PrevHash != v.expectedPrev {
		return fmt.Errorf("audit chain sequence/prevHash mismatch at seq %d", ev.Seq)
	}
	expectedHash, err := ComputeEventHash(ev, v.hmacKey)
	if err != nil {
		return fmt.Errorf("compute hash at seq %d: %w", ev.Seq, err)
	}
	if !hash.ConstantTimeEqual(ev.EventHash, expectedHash) {
		return fmt.Errorf("audit chain tamper detected at seq %d", ev.Seq)
	}
	v.expectedSeq++
	v.expectedPrev = ev.EventHash
	return nil
}

func VerifyChain(events []Event, hmacKey []byte) error {
	v, err := NewChainVerifier(hmacKey)
	if err != nil {
		return err
	}
	for _, ev := range events {
		if err := v.Step(ev); err != nil {
			return err
		}
	}
	return nil
}
