package guardrails

import (
	"bytes"
	"encoding/json"
	"sync"
)

const (
	DefaultMaxResponseBytes = 1024 * 1024
	MaxAllowedResponseBytes = 16 * 1024 * 1024
)

var jsonBufPool = sync.Pool{New: func() any { return bytes.NewBuffer(make([]byte, 0, 4096)) }}

func EncodeBoundedJSON(rows []map[string]any, maxBytes int) (raw json.RawMessage, keptCount int, byteLen int, truncated bool, err error) {
	if maxBytes <= 0 {
		maxBytes = DefaultMaxResponseBytes
	} else if maxBytes > MaxAllowedResponseBytes {
		maxBytes = MaxAllowedResponseBytes
	}
	if len(rows) == 0 {
		return json.RawMessage("[]"), 0, 2, false, nil
	}
	buf := jsonBufPool.Get().(*bytes.Buffer)
	buf.Reset()
	defer func() {
		if buf.Cap() <= 128*1024 {
			jsonBufPool.Put(buf)
		}
	}()
	enc := json.NewEncoder(buf)
	enc.SetEscapeHTML(false)
	buf.WriteByte('[')
	for i, row := range rows {
		snap := buf.Len()
		if keptCount > 0 {
			buf.WriteByte(',')
		}
		if err := enc.Encode(row); err != nil {
			buf.Truncate(snap)
			return nil, 0, 0, false, err
		}
		if b := buf.Bytes(); len(b) > 0 && b[len(b)-1] == '\n' {
			buf.Truncate(len(b) - 1)
		}
		if buf.Len()+1 > maxBytes {
			buf.Truncate(snap)
			truncated = i < len(rows)
			break
		}
		keptCount++
	}
	buf.WriteByte(']')
	out := make([]byte, buf.Len())
	copy(out, buf.Bytes())
	return json.RawMessage(out), keptCount, len(out), truncated, nil
}

func EnforceByteBudget(rows []map[string]any, maxBytes int) ([]map[string]any, int, bool) {
	_, kept, n, trunc, err := EncodeBoundedJSON(rows, maxBytes)
	if err != nil {
		return []map[string]any{}, 2, false
	}
	return rows[:kept], n, trunc
}
