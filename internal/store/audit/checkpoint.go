package audit

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/andylaijianbo/bastionsql/v2/internal/kernel/hash"
)

// Checkpoint pins the hash-chain tip at a point in time. Operators copy the
// file to object storage or a timestamping service so later truncation or
// rewriting of the local audit table is detectable.
type Checkpoint struct {
	Version        string    `json:"version"`
	Seq            int64     `json:"seq"`
	EventHash      string    `json:"eventHash"`
	EventCreatedAt string    `json:"eventCreatedAt"`
	ExportedAt     time.Time `json:"exportedAt"`
}

const CheckpointVersion = "bastionsql/audit-checkpoint/v1"

// WriteCheckpoint writes cp atomically (temp file + rename) with 0600 perms.
func WriteCheckpoint(path string, cp Checkpoint) error {
	if path == "" {
		return fmt.Errorf("checkpoint path is required")
	}
	cp.Version = CheckpointVersion
	if cp.ExportedAt.IsZero() {
		cp.ExportedAt = time.Now().UTC()
	}
	data, err := json.MarshalIndent(cp, "", "  ")
	if err != nil {
		return err
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".audit-checkpoint-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer func() { _ = os.Remove(tmpName) }()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(append(data, '\n')); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}

func ReadCheckpoint(path string) (*Checkpoint, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var cp Checkpoint
	if err := json.Unmarshal(data, &cp); err != nil {
		return nil, fmt.Errorf("parse audit checkpoint: %w", err)
	}
	if cp.Version != "" && cp.Version != CheckpointVersion {
		return nil, fmt.Errorf("unsupported audit checkpoint version %q", cp.Version)
	}
	if cp.Seq <= 0 || cp.EventHash == "" {
		return nil, fmt.Errorf("audit checkpoint is missing seq or eventHash")
	}
	return &cp, nil
}

// VerifyCheckpoint compares the anchored event against the event with the same
// sequence number in the current chain.
func VerifyCheckpoint(anchor Checkpoint, events []Event) error {
	for _, ev := range events {
		if ev.Seq != anchor.Seq {
			continue
		}
		if !hash.ConstantTimeEqual(ev.EventHash, anchor.EventHash) {
			return fmt.Errorf("audit checkpoint mismatch at seq %d: chain was rewritten or truncated", anchor.Seq)
		}
		return nil
	}
	return fmt.Errorf("audit checkpoint references seq %d, which is not present in the chain", anchor.Seq)
}
