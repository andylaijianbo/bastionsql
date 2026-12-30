package httpcontrol

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"

	"github.com/andylaijianbo/bastionsql/v2/internal/surface/httpx"
	"github.com/go-chi/chi/v5"
)

const (
	scimContentType        = "application/scim+json"
	scimSchemaUser         = "urn:ietf:params:scim:schemas:core:2.0:User"
	scimSchemaGroup        = "urn:ietf:params:scim:schemas:core:2.0:Group"
	scimSchemaListResponse = "urn:ietf:params:scim:api:messages:2.0:ListResponse"
	scimSchemaPatchOp      = "urn:ietf:params:scim:api:messages:2.0:PatchOp"
	scimSchemaError        = "urn:ietf:params:scim:api:messages:2.0:Error"
	scimSchemaSPConfig     = "urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"
	scimSchemaSchema       = "urn:ietf:params:scim:schemas:core:2.0:Schema"
	scimManagedBy          = "scim"
	scimActorID            = "scim"
)

// SCIMConfig configures SCIM 2.0 bearer authentication and group-to-role mapping.
type SCIMConfig struct {
	Token      string
	GroupRoles map[string]string
}

type scimState struct {
	mu  sync.RWMutex
	cfg SCIMConfig
}

func newSCIMState() *scimState {
	return &scimState{}
}

func (h *Handler) SetSCIMConfig(cfg SCIMConfig) {
	if h == nil {
		return
	}
	if h.scim == nil {
		h.scim = newSCIMState()
	}
	cleanRoles := make(map[string]string, len(cfg.GroupRoles))
	for k, v := range cfg.GroupRoles {
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)
		if k != "" && v != "" {
			cleanRoles[k] = v
		}
	}
	h.scim.mu.Lock()
	h.scim.cfg = SCIMConfig{
		Token:      strings.TrimSpace(cfg.Token),
		GroupRoles: cleanRoles,
	}
	h.scim.mu.Unlock()
}

func (h *Handler) scimConfig() SCIMConfig {
	if h == nil || h.scim == nil {
		return SCIMConfig{}
	}
	h.scim.mu.RLock()
	cfg := h.scim.cfg
	h.scim.mu.RUnlock()
	return cfg
}

func (h *Handler) mountSCIM(r chi.Router) {
	r.Route("/scim/v2", func(scim chi.Router) {
		scim.Use(h.scimAuthMiddleware)
		scim.Get("/ServiceProviderConfig", h.handleSCIMServiceProviderConfig)
		scim.Get("/Schemas", h.handleSCIMSchemas)
		scim.Get("/Users", h.handleSCIMListUsers)
		scim.Post("/Users", h.handleSCIMCreateUser)
		scim.Get("/Users/{id}", h.handleSCIMGetUser)
		scim.Put("/Users/{id}", h.handleSCIMPutUser)
		scim.Patch("/Users/{id}", h.handleSCIMPatchUser)
		scim.Delete("/Users/{id}", h.handleSCIMDeleteUser)
		scim.Get("/Groups", h.handleSCIMListGroups)
		scim.Post("/Groups", h.handleSCIMCreateGroup)
		scim.Get("/Groups/{id}", h.handleSCIMGetGroup)
		scim.Put("/Groups/{id}", h.handleSCIMPutGroup)
		scim.Patch("/Groups/{id}", h.handleSCIMPatchGroup)
		scim.Delete("/Groups/{id}", h.handleSCIMDeleteGroup)
	})
}

func (h *Handler) scimAuthMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cfg := h.scimConfig()
		if cfg.Token == "" {
			writeSCIMError(w, http.StatusNotFound, "", "SCIM directory sync is not configured")
			return
		}
		tok := strings.TrimSpace(httpx.ExtractBearerToken(r))
		if tok == "" {
			writeSCIMError(w, http.StatusUnauthorized, "", "Missing SCIM bearer token")
			return
		}
		expected := sha256.Sum256([]byte(cfg.Token))
		actual := sha256.Sum256([]byte(tok))
		if subtle.ConstantTimeCompare(expected[:], actual[:]) != 1 {
			writeSCIMError(w, http.StatusUnauthorized, "", "Invalid SCIM bearer token")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func writeSCIMJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", scimContentType)
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeSCIMError(w http.ResponseWriter, status int, scimType, detail string) {
	body := map[string]any{
		"schemas": []string{scimSchemaError},
		"status":  strconv.Itoa(status),
		"detail":  detail,
	}
	if scimType != "" {
		body["scimType"] = scimType
	}
	writeSCIMJSON(w, status, body)
}

func writeSCIMInternalError(w http.ResponseWriter, msg string, err error) {
	slog.Error("SCIM internal error", "op", msg, "error", err)
	writeSCIMError(w, http.StatusInternalServerError, "", "Internal server error")
}

func decodeSCIMJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	if err := httpx.DecodeJSON(w, r, httpx.DefaultMaxJSONBytes, dst); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeSCIMError(w, http.StatusRequestEntityTooLarge, "tooLarge", "Request body exceeds maximum allowed size")
			return false
		}
		writeSCIMError(w, http.StatusBadRequest, "invalidSyntax", "Request body must be a valid JSON object")
		return false
	}
	return true
}

func isDuplicateErr(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "unique constraint") ||
		strings.Contains(msg, "duplicate key") ||
		strings.Contains(msg, "constraint failed: accounts.external_id") ||
		strings.Contains(msg, "constraint failed: scim_groups.display_name")
}

type scimMeta struct {
	ResourceType string `json:"resourceType"`
	Created      string `json:"created,omitempty"`
	LastModified string `json:"lastModified,omitempty"`
	Location     string `json:"location,omitempty"`
}

type scimUserName struct {
	Formatted  string `json:"formatted,omitempty"`
	FamilyName string `json:"familyName,omitempty"`
	GivenName  string `json:"givenName,omitempty"`
}

type scimEmail struct {
	Value   string `json:"value"`
	Type    string `json:"type,omitempty"`
	Primary bool   `json:"primary,omitempty"`
}

type scimMemberRef struct {
	Value   string `json:"value"`
	Display string `json:"display,omitempty"`
	Ref     string `json:"$ref,omitempty"`
}

type scimUser struct {
	Schemas     []string        `json:"schemas"`
	ID          string          `json:"id"`
	ExternalID  string          `json:"externalId,omitempty"`
	UserName    string          `json:"userName"`
	Name        *scimUserName   `json:"name,omitempty"`
	DisplayName string          `json:"displayName,omitempty"`
	Emails      []scimEmail     `json:"emails,omitempty"`
	Active      bool            `json:"active"`
	Groups      []scimMemberRef `json:"groups,omitempty"`
	Meta        scimMeta        `json:"meta"`
}

type scimGroup struct {
	Schemas     []string        `json:"schemas"`
	ID          string          `json:"id"`
	ExternalID  string          `json:"externalId,omitempty"`
	DisplayName string          `json:"displayName"`
	Members     []scimMemberRef `json:"members"`
	Meta        scimMeta        `json:"meta"`
}

type scimPatchRequest struct {
	Schemas    []string      `json:"schemas"`
	Operations []scimPatchOp `json:"Operations"`
}

type scimPatchOp struct {
	Op    string          `json:"op"`
	Path  string          `json:"path"`
	Value json.RawMessage `json:"value"`
}

var scimEqFilterRe = regexp.MustCompile(`(?i)^\s*([a-zA-Z0-9._:]+)\s+eq\s+(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\s]+))\s*$`)

func parseSCIMEqFilter(raw string) (attr, val string, ok bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", "", true
	}
	m := scimEqFilterRe.FindStringSubmatch(raw)
	if m == nil {
		return "", "", false
	}
	attr = strings.ToLower(m[1])
	switch {
	case m[2] != "":
		val = unescapeSCIMQuoted(m[2])
	case m[3] != "":
		val = unescapeSCIMQuoted(m[3])
	default:
		val = m[4]
	}
	return attr, val, true
}

func unescapeSCIMQuoted(s string) string {
	s = strings.ReplaceAll(s, `\"`, `"`)
	s = strings.ReplaceAll(s, `\'`, `'`)
	s = strings.ReplaceAll(s, `\\`, `\`)
	return s
}

func scimPagination(r *http.Request) (startIndex, count int) {
	startIndex = 1
	count = 100
	if raw := strings.TrimSpace(r.URL.Query().Get("startIndex")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n >= 1 {
			startIndex = n
		}
	}
	if raw := strings.TrimSpace(r.URL.Query().Get("count")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n >= 0 {
			count = n
		}
	}
	if count > 500 {
		count = 500
	}
	return startIndex, count
}

func paginateSlice[T any](items []T, startIndex, count int) (page []T, total int) {
	total = len(items)
	offset := startIndex - 1
	if offset >= total || count == 0 {
		return []T{}, total
	}
	end := offset + count
	if end > total {
		end = total
	}
	return items[offset:end], total
}

func parseSCIMBool(raw json.RawMessage) (bool, bool) {
	var b bool
	if err := json.Unmarshal(raw, &b); err == nil {
		return b, true
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		switch strings.ToLower(strings.TrimSpace(s)) {
		case "true":
			return true, true
		case "false":
			return false, true
		}
	}
	return false, false
}

func dedupeStrings(in []string) []string {
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, len(in))
	for _, raw := range in {
		v := strings.TrimSpace(raw)
		if v == "" || seen[v] {
			continue
		}
		seen[v] = true
		out = append(out, v)
	}
	return out
}

func sameStringSet(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	setA := make(map[string]bool, len(a))
	for _, v := range a {
		setA[v] = true
	}
	for _, v := range b {
		if !setA[v] {
			return false
		}
	}
	return true
}

func (h *Handler) handleSCIMServiceProviderConfig(w http.ResponseWriter, _ *http.Request) {
	writeSCIMJSON(w, http.StatusOK, map[string]any{
		"schemas":        []string{scimSchemaSPConfig},
		"patch":          map[string]any{"supported": true},
		"bulk":           map[string]any{"supported": false, "maxOperations": 0, "maxPayloadSize": 0},
		"filter":         map[string]any{"supported": true, "maxResults": 200},
		"changePassword": map[string]any{"supported": false},
		"sort":           map[string]any{"supported": false},
		"etag":           map[string]any{"supported": false},
		"authenticationSchemes": []map[string]any{{
			"type":        "oauthbearertoken",
			"name":        "OAuth Bearer Token",
			"description": "Authentication using the OAuth 2.0 Bearer Token Standard",
			"specUri":     "https://www.rfc-editor.org/info/rfc6750",
			"primary":     true,
		}},
		"meta": scimMeta{
			ResourceType: "ServiceProviderConfig",
			Location:     "/scim/v2/ServiceProviderConfig",
		},
	})
}

func (h *Handler) handleSCIMSchemas(w http.ResponseWriter, _ *http.Request) {
	resources := []map[string]any{
		{
			"schemas":     []string{scimSchemaSchema},
			"id":          scimSchemaUser,
			"name":        "User",
			"description": "User Account",
			"attributes": []map[string]any{
				{"name": "userName", "type": "string", "multiValued": false, "required": true, "uniqueness": "server", "mutability": "readWrite"},
				{"name": "externalId", "type": "string", "multiValued": false, "required": false, "uniqueness": "none", "mutability": "readWrite"},
				{"name": "displayName", "type": "string", "multiValued": false, "required": false, "mutability": "readWrite"},
				{"name": "name", "type": "complex", "multiValued": false, "required": false, "mutability": "readWrite"},
				{"name": "active", "type": "boolean", "multiValued": false, "required": false, "mutability": "readWrite"},
				{"name": "groups", "type": "complex", "multiValued": true, "required": false, "mutability": "readOnly"},
			},
			"meta": scimMeta{ResourceType: "Schema", Location: "/scim/v2/Schemas/" + scimSchemaUser},
		},
		{
			"schemas":     []string{scimSchemaSchema},
			"id":          scimSchemaGroup,
			"name":        "Group",
			"description": "Group",
			"attributes": []map[string]any{
				{"name": "displayName", "type": "string", "multiValued": false, "required": true, "uniqueness": "server", "mutability": "readWrite"},
				{"name": "externalId", "type": "string", "multiValued": false, "required": false, "uniqueness": "none", "mutability": "readWrite"},
				{"name": "members", "type": "complex", "multiValued": true, "required": false, "mutability": "readWrite"},
			},
			"meta": scimMeta{ResourceType: "Schema", Location: "/scim/v2/Schemas/" + scimSchemaGroup},
		},
	}
	writeSCIMJSON(w, http.StatusOK, map[string]any{
		"schemas":      []string{scimSchemaListResponse},
		"totalResults": len(resources),
		"startIndex":   1,
		"itemsPerPage": len(resources),
		"Resources":    resources,
	})
}
