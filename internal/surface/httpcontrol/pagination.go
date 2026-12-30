package httpcontrol

import (
	"encoding/base64"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	berr "github.com/andylaijianbo/bastionsql/v2/internal/kernel/errors"
	"github.com/andylaijianbo/bastionsql/v2/internal/surface/httpx"
)

// maxPageLimit caps the limit query parameter of every Control Plane list.
const maxPageLimit = 500

// pageRequest is the optional cursor pagination of a list request.
type pageRequest struct {
	limit  int // 0 means "return every item" (the pre-pagination behavior)
	offset int
}

// parsePage reads ?limit=1..500 and ?cursor=<opaque> from r. Without limit a
// list returns all items, which keeps existing callers working; with limit it
// returns one page and nextCursor when more items follow.
//
// The cursor is an opaque position in the list's stable order. It is not a
// snapshot: items created or deleted between page requests can shift later
// pages by that many items.
func parsePage(r *http.Request) (pageRequest, error) {
	q := r.URL.Query()
	var p pageRequest
	if raw := strings.TrimSpace(q.Get("limit")); raw != "" {
		n, err := parseLimit(raw)
		if err != nil {
			return p, err
		}
		p.limit = n
	}
	if raw := strings.TrimSpace(q.Get("cursor")); raw != "" {
		off, ok := decodeCursor(raw)
		if !ok {
			return p, errInvalidCursor()
		}
		p.offset = off
	}
	return p, nil
}

// parseLimit validates a non-empty ?limit value.
func parseLimit(raw string) (int, error) {
	n, err := strconv.Atoi(raw)
	if err != nil || n < 1 || n > maxPageLimit {
		return 0, berr.New(berr.CodeValidationFailed, fmt.Sprintf("limit must be an integer between 1 and %d", maxPageLimit), map[string]any{"field": "limit"})
	}
	return n, nil
}

func errInvalidCursor() error {
	return berr.New(berr.CodeValidationFailed, "cursor is invalid; pass nextCursor from the previous page unchanged", map[string]any{"field": "cursor"})
}

// encodeIntCursor and decodeIntCursor carry a tagged integer ("<prefix>:<n>")
// as an opaque base64url cursor.
func encodeIntCursor(prefix string, n int64) string {
	return base64.RawURLEncoding.EncodeToString([]byte(prefix + ":" + strconv.FormatInt(n, 10)))
}

func decodeIntCursor(raw, prefix string, bitSize int) (int64, bool) {
	b, err := base64.RawURLEncoding.DecodeString(raw)
	if err != nil || !strings.HasPrefix(string(b), prefix+":") {
		return 0, false
	}
	n, err := strconv.ParseInt(strings.TrimPrefix(string(b), prefix+":"), 10, bitSize)
	return n, err == nil
}

func encodeCursor(offset int) string { return encodeIntCursor("o", int64(offset)) }

func decodeCursor(raw string) (int, bool) {
	n, ok := decodeIntCursor(raw, "o", strconv.IntSize)
	return int(n), ok && n >= 0
}

// encodeSeqCursor and decodeSeqCursor carry a keyset boundary (an audit
// sequence number) for lists ordered by a monotonic key.
func encodeSeqCursor(seq int64) string { return encodeIntCursor("s", seq) }

func decodeSeqCursor(raw string) (int64, bool) {
	n, ok := decodeIntCursor(raw, "s", 64)
	return n, ok && n > 0
}

// pageItems applies p to items and returns the page and the cursor of the
// next page ("" on the last page or when p has no limit).
func pageItems[T any](items []T, p pageRequest) ([]T, string) {
	if p.offset >= len(items) {
		if p.offset == 0 {
			return items, ""
		}
		return items[:0], ""
	}
	items = items[p.offset:]
	if p.limit == 0 || len(items) <= p.limit {
		return items, ""
	}
	return items[:p.limit], encodeCursor(p.offset + p.limit)
}

// listPayload builds the {"items": [...], "nextCursor": "..."} body of a
// paginated list. nextCursor is omitted on the last page.
func listPayload[T any](r *http.Request, items []T, err error) (map[string]any, error) {
	if err != nil {
		return nil, err
	}
	p, err := parsePage(r)
	if err != nil {
		return nil, err
	}
	return pagePayload(items, p), nil
}

// pagePayload applies p to items and builds the list body. A nil slice is
// sent as [].
func pagePayload[T any](items []T, p pageRequest) map[string]any {
	if items == nil {
		items = []T{}
	}
	page, next := pageItems(items, p)
	out := map[string]any{"items": page}
	if next != "" {
		out["nextCursor"] = next
	}
	return out
}

// writeList writes a paginated list response, or err.
func writeList[T any](w http.ResponseWriter, r *http.Request, items []T, err error) {
	payload, err := listPayload(r, items, err)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, payload)
}
