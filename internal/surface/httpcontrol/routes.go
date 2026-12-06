package httpcontrol

import (
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/bastionsql/bastionsql/internal/contract"
	"github.com/bastionsql/bastionsql/internal/engine"
	"github.com/bastionsql/bastionsql/internal/engine/datasource"
	"github.com/bastionsql/bastionsql/internal/governance"
	"github.com/bastionsql/bastionsql/internal/governance/policy"
	"github.com/bastionsql/bastionsql/internal/kernel/bundle"
	berr "github.com/bastionsql/bastionsql/internal/kernel/errors"
	"github.com/bastionsql/bastionsql/internal/kernel/hash"
	"github.com/bastionsql/bastionsql/internal/store"
	"github.com/bastionsql/bastionsql/internal/store/audit"
	"github.com/go-chi/chi/v5"
)

const sessionCookieName = "bastion_session"

// SystemInfoProvider supplies runtime status for GET /api/v1/system/info.
type SystemInfoProvider interface {
	Role() string
	Mode() string
	WasmWarmupMs() int64
	SchemaVersion() string
	DataPlaneURL() string
}

type deviceEntry struct {
	DeviceCode string
	UserCode   string
	ExpiresAt  time.Time
	Approved   bool
	Denied     bool
	Token      string
	Account    *store.AccountRecord
}

// Handler mounts all Control Plane HTTP authentication, API governance, IAM,
// observability, snapshot, and SSE endpoints.
type Handler struct {
	store      store.Store
	gov        *governance.Service
	execSvc    *engine.ExecutionService
	dsRegistry *datasource.Registry
	sysInfo    SystemInfoProvider

	deviceMu sync.Mutex
	devices  map[string]*deviceEntry
}

func NewHandler(
	st store.Store,
	gov *governance.Service,
	execSvc *engine.ExecutionService,
	dsRegistry *datasource.Registry,
	sysInfo SystemInfoProvider,
) *Handler {
	return &Handler{
		store:      st,
		gov:        gov,
		execSvc:    execSvc,
		dsRegistry: dsRegistry,
		sysInfo:    sysInfo,
		devices:    make(map[string]*deviceEntry),
	}
}

// HashPassword produces a salted PBKDF2-SHA256 password hash suitable for AccountRecord.PasswordHash.
func HashPassword(password string) (string, error) {
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	dk, err := pbkdf2.Key(sha256.New, password, salt, 100000, 32)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("pbkdf2_sha256$100000$%s$%s", hex.EncodeToString(salt), hex.EncodeToString(dk)), nil
}

// VerifyPassword compares a plaintext password against a stored HashPassword digest in constant time.
func VerifyPassword(stored, password string) bool {
	parts := strings.Split(stored, "$")
	if len(parts) != 4 || parts[0] != "pbkdf2_sha256" {
		return false
	}
	iter, err := strconv.Atoi(parts[1])
	if err != nil || iter < 1000 {
		return false
	}
	salt, err := hex.DecodeString(parts[2])
	if err != nil {
		return false
	}
	want, err := hex.DecodeString(parts[3])
	if err != nil {
		return false
	}
	got, err := pbkdf2.Key(sha256.New, password, salt, iter, len(want))
	if err != nil {
		return false
	}
	return subtle.ConstantTimeCompare(got, want) == 1
}

// Mount attaches /auth/* and /api/v1/* routes to r.
func (h *Handler) Mount(r chi.Router) {
	r.Post("/auth/login", h.handleLogin)
	r.Post("/auth/logout", h.handleLogout)
	r.Get("/auth/session", h.handleSession)
	r.Post("/auth/device/start", h.handleDeviceStart)
	r.Post("/auth/device/token", h.handleDeviceToken)
	r.Post("/auth/device/approve", h.requireControlAuth(h.handleDeviceApprove))

	r.Route("/api/v1", func(api chi.Router) {
		api.Use(h.controlAuthMiddleware)

		api.Get("/system/info", h.handleSystemInfo)

		api.Get("/datasources", h.handleListDatasources)
		api.Post("/datasources", h.handleUpsertDatasource)
		api.Post("/datasources/{id}/test", h.handleTestDatasource)
		api.Get("/datasources/{id}/schema", h.handleIntrospectDatasource)

		api.Get("/apis", h.handleListAPIs)
		api.Post("/apis", h.handleSaveAPI)
		api.Get("/apis/{id}", h.handleGetAPI)
		api.Post("/apis/{id}/lock", h.handleAcquireLock)
		api.Delete("/apis/{id}/lock", h.handleReleaseLock)
		api.Post("/apis/{id}/debug-run", h.handleDebugRun)
		api.Get("/apis/{id}/releases", h.handleListReleases)
		api.Post("/apis/{id}/rollback", h.handleRollback)

		api.Get("/candidates", h.handleListCandidates)
		api.Post("/candidates", h.handleProposeCandidate)
		api.Post("/candidates/{id}/acceptance", h.handleRunAcceptance)
		api.Post("/candidates/{id}/approve", h.handleApproveCandidate)
		api.Post("/candidates/{id}/reject", h.handleRejectCandidate)
		api.Post("/candidates/{id}/activate", h.handleActivateCandidate)

		api.Get("/consumers", h.handleListConsumers)
		api.Post("/consumers", h.handleUpsertConsumer)
		api.Post("/consumers/{id}/credentials", h.handleIssueConsumerCredential)

		api.Get("/bindings", h.handleListBindings)
		api.Post("/bindings", h.handleUpsertBinding)

		api.Get("/accounts", h.handleListAccounts)
		api.Get("/invocations", h.handleListInvocations)
		api.Get("/audit", h.handleListAudit)
		api.Get("/events", h.handleSSEEvents)

		api.Get("/snapshot/export", h.handleSnapshotExport)
		api.Post("/snapshot/import", h.handleSnapshotImport)
	})
}

type authContext struct {
	account *store.AccountRecord
	session *store.SessionRecord
}

func (h *Handler) resolveAuth(r *http.Request) (*authContext, *berr.BastionError) {
	if authz := strings.TrimSpace(r.Header.Get("Authorization")); authz != "" {
		parts := strings.SplitN(authz, " ", 2)
		if len(parts) == 2 && strings.EqualFold(parts[0], "Bearer") {
			tok := strings.TrimSpace(parts[1])
			if strings.HasPrefix(tok, "bsql_c_") {
				return nil, berr.New(berr.CodeForbidden, "Consumer credentials (bsql_c_*) cannot access the Control Plane")
			}
			acc, err := h.store.AuthenticateAuthorByTokenHash(r.Context(), hash.SHA256Hex([]byte(tok)))
			if err != nil {
				return nil, berr.New(berr.CodeExecutionFailed, err.Error())
			}
			if acc == nil {
				return nil, berr.New(berr.CodeUnauthenticated, "Invalid or expired author token")
			}
			return &authContext{account: acc}, nil
		}
	}

	cookie, err := r.Cookie(sessionCookieName)
	if err != nil || strings.TrimSpace(cookie.Value) == "" {
		return nil, berr.New(berr.CodeUnauthenticated, "Control plane session or author bearer token required")
	}
	sess, err := h.store.GetSession(r.Context(), cookie.Value)
	if err != nil {
		return nil, berr.New(berr.CodeExecutionFailed, err.Error())
	}
	if sess == nil {
		return nil, berr.New(berr.CodeUnauthenticated, "Session expired or invalid")
	}

	if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != http.MethodOptions {
		csrf := strings.TrimSpace(r.Header.Get("X-Bastion-CSRF"))
		if csrf == "" || subtle.ConstantTimeCompare([]byte(csrf), []byte(sess.CSRFToken)) != 1 {
			return nil, berr.New(berr.CodeForbidden, "Missing or invalid X-Bastion-CSRF header")
		}
	}

	acc, err := h.store.GetAccount(r.Context(), sess.AccountID)
	if err != nil {
		return nil, berr.New(berr.CodeExecutionFailed, err.Error())
	}
	if acc == nil || acc.Status == "disabled" {
		return nil, berr.New(berr.CodeUnauthenticated, "Account unavailable")
	}
	return &authContext{account: acc, session: sess}, nil
}

func (h *Handler) controlAuthMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ac, bErr := h.resolveAuth(r)
		if bErr != nil {
			writeBastionError(w, bErr)
			return
		}
		_ = ac
		next.ServeHTTP(w, r)
	})
}

func (h *Handler) requireControlAuth(fn func(w http.ResponseWriter, r *http.Request, acc *store.AccountRecord)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ac, bErr := h.resolveAuth(r)
		if bErr != nil {
			writeBastionError(w, bErr)
			return
		}
		fn(w, r, ac.account)
	}
}

func (h *Handler) actorFromRequest(w http.ResponseWriter, r *http.Request) (*store.AccountRecord, bool) {
	ac, bErr := h.resolveAuth(r)
	if bErr != nil {
		writeBastionError(w, bErr)
		return nil, false
	}
	return ac.account, true
}

func (h *Handler) handleLogin(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeBastionError(w, berr.New(berr.CodeValidationFailed, "Invalid login JSON"))
		return
	}
	username := strings.TrimSpace(body.Username)
	if username == "" || body.Password == "" {
		writeBastionError(w, berr.New(berr.CodeValidationFailed, "username and password are required"))
		return
	}

	// Match by account ID first, then exact case-insensitive Name.
	var matched *store.AccountRecord
	if acc, _ := h.store.GetAccount(r.Context(), username); acc != nil {
		matched = acc
	} else {
		list, err := h.store.ListAccounts(r.Context())
		if err == nil {
			for i := range list {
				if strings.EqualFold(list[i].Name, username) || strings.EqualFold(list[i].ID, username) {
					matched, _ = h.store.GetAccount(r.Context(), list[i].ID)
					break
				}
			}
		}
	}
	if matched == nil || !VerifyPassword(matched.PasswordHash, body.Password) {
		writeBastionError(w, berr.New(berr.CodeUnauthenticated, "Invalid username or password"))
		return
	}
	if strings.EqualFold(matched.Kind, "agent") || matched.Status == "disabled" {
		writeBastionError(w, berr.New(berr.CodeForbidden, "Account cannot sign in interactively"))
		return
	}

	sessID := "sess_" + randomHex(16)
	csrf := randomHex(16)
	sess := store.SessionRecord{
		ID:        sessID,
		AccountID: matched.ID,
		CSRFToken: csrf,
		ExpiresAt: time.Now().UTC().Add(12 * time.Hour),
	}
	if err := h.store.CreateSession(r.Context(), sess); err != nil {
		writeError(w, err)
		return
	}

	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    sessID,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   12 * 3600,
	})
	_, _ = h.store.AppendAudit(r.Context(), audit.Event{
		ActorID:      matched.ID,
		Action:       "auth.login",
		ResourceType: "session",
		ResourceID:   sessID,
		Summary:      "User signed in to Control Plane",
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"authenticated": true,
		"csrfToken":     csrf,
		"account":       accountDTO(matched),
	})
}

func (h *Handler) handleLogout(w http.ResponseWriter, r *http.Request) {
	if cookie, err := r.Cookie(sessionCookieName); err == nil && cookie.Value != "" {
		_ = h.store.DeleteSession(r.Context(), cookie.Value)
	}
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    "",
		Path:     "/",
		HttpOnly: true,
		MaxAge:   -1,
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (h *Handler) handleSession(w http.ResponseWriter, r *http.Request) {
	cookie, err := r.Cookie(sessionCookieName)
	if err != nil || strings.TrimSpace(cookie.Value) == "" {
		writeJSON(w, http.StatusOK, map[string]any{"authenticated": false})
		return
	}
	sess, err := h.store.GetSession(r.Context(), cookie.Value)
	if err != nil || sess == nil {
		writeJSON(w, http.StatusOK, map[string]any{"authenticated": false})
		return
	}
	acc, err := h.store.GetAccount(r.Context(), sess.AccountID)
	if err != nil || acc == nil {
		writeJSON(w, http.StatusOK, map[string]any{"authenticated": false})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"authenticated": true,
		"csrfToken":     sess.CSRFToken,
		"account":       accountDTO(acc),
	})
}

func (h *Handler) handleDeviceStart(w http.ResponseWriter, _ *http.Request) {
	devCode := randomHex(16)
	userCode := strings.ToUpper(randomHex(3)[:4]) + "-" + strings.ToUpper(randomHex(3)[:4])
	entry := &deviceEntry{
		DeviceCode: devCode,
		UserCode:   userCode,
		ExpiresAt:  time.Now().UTC().Add(10 * time.Minute),
	}
	h.deviceMu.Lock()
	h.devices[devCode] = entry
	h.deviceMu.Unlock()

	writeJSON(w, http.StatusOK, map[string]any{
		"deviceCode":       devCode,
		"userCode":         userCode,
		"verificationUri":  "/auth/device",
		"expiresInSeconds": 600,
		"intervalSeconds":  2,
	})
}

func (h *Handler) handleDeviceApprove(w http.ResponseWriter, r *http.Request, acc *store.AccountRecord) {
	var body struct {
		UserCode string `json:"userCode"`
		Approve  *bool  `json:"approve"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeBastionError(w, berr.New(berr.CodeValidationFailed, "Invalid JSON"))
		return
	}
	approve := true
	if body.Approve != nil {
		approve = *body.Approve
	}

	h.deviceMu.Lock()
	var target *deviceEntry
	for _, e := range h.devices {
		if strings.EqualFold(e.UserCode, strings.TrimSpace(body.UserCode)) && e.ExpiresAt.After(time.Now().UTC()) {
			target = e
			break
		}
	}
	h.deviceMu.Unlock()

	if target == nil {
		writeBastionError(w, berr.New(berr.CodeNotFound, "Device userCode not found or expired"))
		return
	}
	if !approve {
		h.deviceMu.Lock()
		target.Denied = true
		h.deviceMu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "denied": true})
		return
	}

	rawTok := "bsql_a_" + randomHex(20)
	tokRec := store.AuthorTokenRecord{
		ID:         "atok_" + randomHex(8),
		AccountID:  acc.ID,
		Name:       "device-flow-" + target.UserCode,
		Prefix:     rawTok[:12],
		TokenHash:  hash.SHA256Hex([]byte(rawTok)),
		ExpiresAt:  ptrTime(time.Now().UTC().Add(30 * 24 * time.Hour)),
	}
	if err := h.store.CreateAuthorToken(r.Context(), tokRec); err != nil {
		writeError(w, err)
		return
	}

	h.deviceMu.Lock()
	target.Approved = true
	target.Token = rawTok
	target.Account = acc
	h.deviceMu.Unlock()

	_, _ = h.store.AppendAudit(r.Context(), audit.Event{
		ActorID:      acc.ID,
		Action:       "auth.device_approved",
		ResourceType: "author_token",
		ResourceID:   tokRec.ID,
		Summary:      "Device code flow approved",
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (h *Handler) handleDeviceToken(w http.ResponseWriter, r *http.Request) {
	var body struct {
		DeviceCode string `json:"deviceCode"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeBastionError(w, berr.New(berr.CodeValidationFailed, "Invalid JSON"))
		return
	}

	h.deviceMu.Lock()
	defer h.deviceMu.Unlock()
	entry := h.devices[strings.TrimSpace(body.DeviceCode)]
	if entry == nil || !entry.ExpiresAt.After(time.Now().UTC()) {
		writeBastionError(w, berr.New(berr.CodeNotFound, "Unknown or expired deviceCode"))
		return
	}
	if entry.Denied {
		writeJSON(w, http.StatusOK, map[string]any{"status": "denied"})
		return
	}
	if !entry.Approved {
		writeJSON(w, http.StatusOK, map[string]any{"status": "pending"})
		return
	}
	tok := entry.Token
	acc := entry.Account
	delete(h.devices, body.DeviceCode)
	writeJSON(w, http.StatusOK, map[string]any{
		"status":  "approved",
		"token":   tok,
		"account": accountDTO(acc),
	})
}

func (h *Handler) handleSystemInfo(w http.ResponseWriter, _ *http.Request) {
	pol := h.gov.Policy()
	var polVersion, polADR, polHash string
	if pol != nil {
		polVersion = pol.Version
		polADR = pol.ADR
		polHash = pol.Hash
	}
	info := map[string]any{
		"storeDialect":          h.store.Dialect(),
		"approvalPolicyVersion": polVersion,
		"approvalPolicyAdr":     polADR,
		"approvalPolicyHash":    polHash,
	}
	if h.sysInfo != nil {
		info["role"] = h.sysInfo.Role()
		info["mode"] = h.sysInfo.Mode()
		info["wasmWarmupMs"] = h.sysInfo.WasmWarmupMs()
		info["schemaVersion"] = h.sysInfo.SchemaVersion()
		info["dataPlaneUrl"] = h.sysInfo.DataPlaneURL()
	}
	writeJSON(w, http.StatusOK, info)
}

func (h *Handler) handleListDatasources(w http.ResponseWriter, r *http.Request) {
	list, err := h.store.ListDatasources(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	items := make([]map[string]any, 0, len(list))
	for _, d := range list {
		items = append(items, map[string]any{
			"id":          d.ID,
			"name":        d.Name,
			"dialect":     d.Dialect,
			"kind":        d.Dialect,
			"environment": d.Environment,
			"status":      d.Status,
			"ownerTeam":   d.OwnerTeam,
			"hasSecret":   true,
			"createdAt":   d.CreatedAt,
			"updatedAt":   d.UpdatedAt,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (h *Handler) handleUpsertDatasource(w http.ResponseWriter, r *http.Request) {
	actor, ok := h.actorFromRequest(w, r)
	if !ok {
		return
	}
	if !governance.CanManageIAM(actor) && !governance.CanEditDraft(actor) {
		writeBastionError(w, berr.New(berr.CodeForbidden, "Account cannot manage datasources"))
		return
	}
	var req struct {
		ID               string `json:"id"`
		Name             string `json:"name"`
		Dialect          string `json:"dialect"`
		Kind             string `json:"kind"`
		Environment      string `json:"environment"`
		ConnectionString string `json:"connectionString"`
		DSN              string `json:"dsn"`
		BaseURL          string `json:"baseUrl"`
		Path             string `json:"path"`
		OwnerTeam        string `json:"ownerTeam"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeBastionError(w, berr.New(berr.CodeValidationFailed, "Invalid datasource JSON"))
		return
	}
	dialect := firstNonEmpty(req.Dialect, req.Kind)
	if req.Name == "" || dialect == "" {
		writeBastionError(w, berr.New(berr.CodeValidationFailed, "name and dialect/kind are required"))
		return
	}
	id := req.ID
	if id == "" {
		id = "ds_" + randomHex(6)
	}
	env := firstNonEmpty(req.Environment, "dev")
	connStr := firstNonEmpty(req.ConnectionString, req.DSN, req.BaseURL)
	conn := store.DatasourceConnection{
		ConnectionString: connStr,
		RawPath:          req.Path,
	}
	if err := h.store.UpsertDatasource(r.Context(), store.DatasourceRecord{
		ID:          id,
		Name:        req.Name,
		Dialect:     dialect,
		Environment: env,
		Status:      "healthy",
		OwnerTeam:   req.OwnerTeam,
	}, conn); err != nil {
		writeError(w, err)
		return
	}
	_, _ = h.store.AppendAudit(r.Context(), audit.Event{
		ActorID:      actor.ID,
		Action:       "datasource.upserted",
		ResourceType: "datasource",
		ResourceID:   id,
		Summary:      "Datasource configuration saved",
	})
	rec, _, _ := h.store.GetDatasource(r.Context(), id)
	writeJSON(w, http.StatusOK, rec)
}

func (h *Handler) handleTestDatasource(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	res := h.dsRegistry.TestConnection(r.Context(), id)
	writeJSON(w, http.StatusOK, res)
}

func (h *Handler) handleIntrospectDatasource(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	schema, err := h.dsRegistry.IntrospectSchema(r.Context(), id)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, schema)
}

func (h *Handler) handleListAPIs(w http.ResponseWriter, r *http.Request) {
	apis, err := h.store.ListAPIs(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	releases, err := h.store.ListActiveReleases(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	relByAPI := map[string]store.ReleaseRecord{}
	for _, rel := range releases {
		if cur, ok := relByAPI[rel.APIID]; !ok || rel.ReleaseNo > cur.ReleaseNo {
			relByAPI[rel.APIID] = rel
		}
	}

	items := make([]map[string]any, 0, len(apis))
	for _, a := range apis {
		item := map[string]any{
			"id":              a.ID,
			"name":            a.Name,
			"ownerTeam":       a.OwnerTeam,
			"ownerId":         a.OwnerID,
			"activeReleaseNo": a.ActiveReleaseNo,
			"updatedAt":       a.UpdatedAt,
		}
		if rel, ok := relByAPI[a.ID]; ok {
			var def any
			_ = json.Unmarshal(rel.DefinitionJSON, &def)
			item["definition"] = def
			item["environment"] = rel.Environment
		}
		items = append(items, item)
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (h *Handler) handleSaveAPI(w http.ResponseWriter, r *http.Request) {
	actor, ok := h.actorFromRequest(w, r)
	if !ok {
		return
	}
	var req struct {
		ID              string                      `json:"id"`
		Definition      contract.APIDefinition      `json:"definition"`
		AcceptanceCases []governance.AcceptanceCase `json:"acceptanceCases"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeBastionError(w, berr.New(berr.CodeValidationFailed, "Invalid API definition payload"))
		return
	}
	apiID := firstNonEmpty(req.ID, req.Definition.API.ID)
	saved, capIR, err := h.gov.SaveAPIDraft(r.Context(), actor, governance.ViaHTTP, apiID, req.Definition, req.AcceptanceCases)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"api": saved, "capability": capIR})
}

func (h *Handler) handleGetAPI(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	apiRec, err := h.store.GetAPI(r.Context(), id)
	if err != nil {
		writeError(w, err)
		return
	}
	if apiRec == nil {
		writeBastionError(w, berr.New(berr.CodeNotFound, fmt.Sprintf("API %q not found", id)))
		return
	}
	lock, _ := h.store.GetEditLock(r.Context(), id)
	releases, _ := h.store.ListReleases(r.Context(), id, r.URL.Query().Get("env"))
	cands, _ := h.store.ListCandidates(r.Context(), id)
	writeJSON(w, http.StatusOK, map[string]any{
		"api":        apiRec,
		"lock":       lock,
		"releases":   releases,
		"candidates": cands,
	})
}

func (h *Handler) handleAcquireLock(w http.ResponseWriter, r *http.Request) {
	actor, ok := h.actorFromRequest(w, r)
	if !ok {
		return
	}
	id := chi.URLParam(r, "id")
	lock, err := h.gov.AcquireEditLock(r.Context(), actor, id)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, lock)
}

func (h *Handler) handleReleaseLock(w http.ResponseWriter, r *http.Request) {
	actor, ok := h.actorFromRequest(w, r)
	if !ok {
		return
	}
	id := chi.URLParam(r, "id")
	if err := h.gov.ReleaseEditLock(r.Context(), actor, id); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (h *Handler) handleDebugRun(w http.ResponseWriter, r *http.Request) {
	actor, ok := h.actorFromRequest(w, r)
	if !ok {
		return
	}
	id := chi.URLParam(r, "id")
	var req struct {
		Environment string                  `json:"environment"`
		Env         string                  `json:"env"`
		Params      map[string]any          `json:"params"`
		Fields      []string                `json:"fields"`
		MaxRows     int                     `json:"maxRows"`
		TimeoutMs   int                     `json:"timeoutMs"`
		Definition  *contract.APIDefinition `json:"definition"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeBastionError(w, berr.New(berr.CodeValidationFailed, "Invalid debug-run JSON"))
		return
	}
	env := firstNonEmpty(req.Environment, req.Env, "dev")
	res, err := h.execSvc.ExecuteDebug(r.Context(), engine.DebugRequest{
		ActorID:            actor.ID,
		APIID:              id,
		Environment:        env,
		Params:             req.Params,
		RequestedFields:    req.Fields,
		MaxRows:            req.MaxRows,
		TimeoutMs:          req.TimeoutMs,
		DefinitionOverride: req.Definition,
	})
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (h *Handler) handleListReleases(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	env := r.URL.Query().Get("env")
	items, err := h.store.ListReleases(r.Context(), id, env)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (h *Handler) handleRollback(w http.ResponseWriter, r *http.Request) {
	actor, ok := h.actorFromRequest(w, r)
	if !ok {
		return
	}
	id := chi.URLParam(r, "id")
	var body struct {
		TargetVersion int    `json:"targetVersion"`
		Environment   string `json:"environment"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeBastionError(w, berr.New(berr.CodeValidationFailed, "Invalid rollback JSON"))
		return
	}
	rel, err := h.gov.RollbackRelease(r.Context(), actor, governance.ViaHTTP, id, firstNonEmpty(body.Environment, "dev"), body.TargetVersion)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, rel)
}

func (h *Handler) handleListCandidates(w http.ResponseWriter, r *http.Request) {
	apiID := r.URL.Query().Get("apiId")
	items, err := h.store.ListCandidates(r.Context(), apiID)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (h *Handler) handleProposeCandidate(w http.ResponseWriter, r *http.Request) {
	actor, ok := h.actorFromRequest(w, r)
	if !ok {
		return
	}
	var req struct {
		APIID           string                      `json:"apiId"`
		Environment     string                      `json:"environment"`
		Definition      contract.APIDefinition      `json:"definition"`
		AcceptanceCases []governance.AcceptanceCase `json:"acceptanceCases"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeBastionError(w, berr.New(berr.CodeValidationFailed, "Invalid candidate payload"))
		return
	}
	apiID := firstNonEmpty(req.APIID, req.Definition.API.ID)
	cand, risk, err := h.gov.ProposeCandidate(r.Context(), actor, governance.ViaHTTP, apiID, firstNonEmpty(req.Environment, "dev"), req.Definition, req.AcceptanceCases)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"candidate": cand, "risk": risk})
}

func (h *Handler) handleRunAcceptance(w http.ResponseWriter, r *http.Request) {
	actor, ok := h.actorFromRequest(w, r)
	if !ok {
		return
	}
	id := chi.URLParam(r, "id")
	cand, rep, err := h.gov.RunCandidateAcceptance(r.Context(), actor, id)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"candidate": cand, "acceptance": rep})
}

func (h *Handler) handleApproveCandidate(w http.ResponseWriter, r *http.Request) {
	h.decideCandidate(w, r, "Approved")
}

func (h *Handler) handleRejectCandidate(w http.ResponseWriter, r *http.Request) {
	h.decideCandidate(w, r, "ChangesRequested")
}

func (h *Handler) decideCandidate(w http.ResponseWriter, r *http.Request, decision string) {
	actor, ok := h.actorFromRequest(w, r)
	if !ok {
		return
	}
	id := chi.URLParam(r, "id")
	var body struct {
		Comment string `json:"comment"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	cand, err := h.gov.ApproveCandidate(r.Context(), actor, governance.ViaHTTP, id, decision, body.Comment)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, cand)
}

func (h *Handler) handleActivateCandidate(w http.ResponseWriter, r *http.Request) {
	actor, ok := h.actorFromRequest(w, r)
	if !ok {
		return
	}
	id := chi.URLParam(r, "id")
	rel, err := h.gov.ActivateCandidate(r.Context(), actor, governance.ViaHTTP, id)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, rel)
}

func (h *Handler) handleListConsumers(w http.ResponseWriter, r *http.Request) {
	list, err := h.store.ListConsumers(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	items := make([]map[string]any, 0, len(list))
	for _, c := range list {
		creds, _ := h.store.ListConsumerCredentials(r.Context(), c.ID)
		items = append(items, map[string]any{
			"id":          c.ID,
			"name":        c.Name,
			"kind":        c.Kind,
			"team":        c.Team,
			"status":      c.Status,
			"credentials": creds,
			"createdAt":   c.CreatedAt,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (h *Handler) handleUpsertConsumer(w http.ResponseWriter, r *http.Request) {
	actor, ok := h.actorFromRequest(w, r)
	if !ok {
		return
	}
	if !governance.CanManageIAM(actor) {
		writeBastionError(w, berr.New(berr.CodeForbidden, "Admin role required to manage consumers"))
		return
	}
	var body struct {
		ID   string `json:"id"`
		Name string `json:"name"`
		Kind string `json:"kind"`
		Team string `json:"team"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeBastionError(w, berr.New(berr.CodeValidationFailed, "Invalid consumer JSON"))
		return
	}
	if body.Name == "" {
		writeBastionError(w, berr.New(berr.CodeValidationFailed, "name is required"))
		return
	}
	id := firstNonEmpty(body.ID, "cons_"+randomHex(6))
	rec := store.ConsumerRecord{
		ID:     id,
		Name:   body.Name,
		Kind:   firstNonEmpty(body.Kind, "agent"),
		Team:   body.Team,
		Status: "active",
	}
	if err := h.store.UpsertConsumer(r.Context(), rec); err != nil {
		writeError(w, err)
		return
	}
	out, _ := h.store.GetConsumer(r.Context(), id)
	writeJSON(w, http.StatusOK, out)
}

func (h *Handler) handleIssueConsumerCredential(w http.ResponseWriter, r *http.Request) {
	actor, ok := h.actorFromRequest(w, r)
	if !ok {
		return
	}
	if !governance.CanManageIAM(actor) {
		writeBastionError(w, berr.New(berr.CodeForbidden, "Admin role required to issue consumer credentials"))
		return
	}
	consumerID := chi.URLParam(r, "id")
	var body struct {
		Name          string `json:"name"`
		ExpiresInDays int    `json:"expiresInDays"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	rawSecret := "bsql_c_" + randomHex(20)
	var exp *time.Time
	if body.ExpiresInDays > 0 {
		t := time.Now().UTC().Add(time.Duration(body.ExpiresInDays) * 24 * time.Hour)
		exp = &t
	}
	cred := store.ConsumerCredentialRecord{
		ID:         "cred_" + randomHex(8),
		ConsumerID: consumerID,
		Name:       firstNonEmpty(body.Name, "default-key"),
		Prefix:     rawSecret[:12],
		SecretHash: hash.SHA256Hex([]byte(rawSecret)),
		ExpiresAt:  exp,
	}
	if err := h.store.CreateConsumerCredential(r.Context(), cred); err != nil {
		writeError(w, err)
		return
	}
	_, _ = h.store.AppendAudit(r.Context(), audit.Event{
		ActorID:      actor.ID,
		Action:       "consumer.credential_issued",
		ResourceType: "consumer",
		ResourceID:   consumerID,
		Summary:      "Consumer API key issued",
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"credentialId": cred.ID,
		"token":        rawSecret,
		"prefix":       cred.Prefix,
		"expiresAt":    cred.ExpiresAt,
	})
}

func (h *Handler) handleListBindings(w http.ResponseWriter, r *http.Request) {
	filter := store.BindingFilter{
		ConsumerID:  r.URL.Query().Get("consumerId"),
		APIID:       r.URL.Query().Get("apiId"),
		Environment: r.URL.Query().Get("environment"),
	}
	items, err := h.store.ListBindings(r.Context(), filter)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (h *Handler) handleUpsertBinding(w http.ResponseWriter, r *http.Request) {
	actor, ok := h.actorFromRequest(w, r)
	if !ok {
		return
	}
	if !governance.CanManageIAM(actor) {
		writeBastionError(w, berr.New(berr.CodeForbidden, "Admin role required to manage bindings"))
		return
	}
	var body struct {
		ID              string   `json:"id"`
		ConsumerID      string   `json:"consumerId"`
		APIID           string   `json:"apiId"`
		Environment     string   `json:"environment"`
		AllowedFields   []string `json:"allowedFields"`
		RateLimitPerMin int      `json:"rateLimitPerMin"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeBastionError(w, berr.New(berr.CodeValidationFailed, "Invalid binding JSON"))
		return
	}
	if body.ConsumerID == "" || body.APIID == "" {
		writeBastionError(w, berr.New(berr.CodeValidationFailed, "consumerId and apiId are required"))
		return
	}
	env := firstNonEmpty(body.Environment, "dev")
	id := firstNonEmpty(body.ID, "bind_"+randomHex(6))
	rate := body.RateLimitPerMin
	if rate <= 0 {
		rate = 120
	}
	bRec := store.AccessBindingRecord{
		ID:              id,
		ConsumerID:      body.ConsumerID,
		APIID:           body.APIID,
		Environment:     env,
		AllowedFields:   body.AllowedFields,
		RateLimitPerMin: rate,
		ApprovedBy:      actor.ID,
	}
	if err := h.store.UpsertBinding(r.Context(), bRec); err != nil {
		writeError(w, err)
		return
	}
	_ = h.store.EventBus().Publish(r.Context(), store.DomainEvent{
		Type:        "binding.updated",
		ConsumerID:  body.ConsumerID,
		APIID:       body.APIID,
		Environment: env,
	})
	saved, _ := h.store.GetBinding(r.Context(), body.ConsumerID, body.APIID, env)
	writeJSON(w, http.StatusOK, saved)
}

func (h *Handler) handleListAccounts(w http.ResponseWriter, r *http.Request) {
	list, err := h.store.ListAccounts(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	items := make([]map[string]any, 0, len(list))
	for i := range list {
		items = append(items, accountDTO(&list[i]))
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (h *Handler) handleListInvocations(w http.ResponseWriter, r *http.Request) {
	apiID := r.URL.Query().Get("apiId")
	limit := 100
	if raw := r.URL.Query().Get("limit"); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 && n <= 500 {
			limit = n
		}
	}
	items, err := h.store.ListInvocations(r.Context(), apiID, limit)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (h *Handler) handleListAudit(w http.ResponseWriter, r *http.Request) {
	items, err := h.store.ListAuditEvents(r.Context(), 200)
	if err != nil {
		writeError(w, err)
		return
	}
	verifyErr := h.store.VerifyAuditChain(r.Context())
	resp := map[string]any{
		"verified": verifyErr == nil,
		"count":    len(items),
		"items":    items,
	}
	if verifyErr != nil {
		resp["verifyError"] = verifyErr.Error()
	}
	writeJSON(w, http.StatusOK, resp)
}

func (h *Handler) handleSSEEvents(w http.ResponseWriter, r *http.Request) {
	ch, err := h.store.EventBus().Subscribe(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	flusher, canFlush := w.(http.Flusher)

	_, _ = w.Write([]byte(": bastionsql-events-ready\n\n"))
	if canFlush {
		flusher.Flush()
	}

	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-ticker.C:
			_, _ = w.Write([]byte(": keepalive\n\n"))
			if canFlush {
				flusher.Flush()
			}
		case ev, ok := <-ch:
			if !ok {
				return
			}
			b, _ := json.Marshal(ev)
			_, _ = fmt.Fprintf(w, "event: domain\ndata: %s\n\n", b)
			if canFlush {
				flusher.Flush()
			}
		}
	}
}

func (h *Handler) handleSnapshotExport(w http.ResponseWriter, r *http.Request) {
	snap, err := bundle.Export(r.Context(), h.store)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (h *Handler) handleSnapshotImport(w http.ResponseWriter, r *http.Request) {
	actor, ok := h.actorFromRequest(w, r)
	if !ok {
		return
	}
	if !governance.CanActivateOrRollback(actor) {
		writeBastionError(w, berr.New(berr.CodeForbidden, "Reviewer or admin role required to import snapshots"))
		return
	}
	var snap bundle.SnapshotBundle
	if err := json.NewDecoder(r.Body).Decode(&snap); err != nil {
		writeBastionError(w, berr.New(berr.CodeValidationFailed, "Invalid snapshot JSON"))
		return
	}
	summary, err := bundle.Import(r.Context(), h.store, actor.ID, &snap)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, summary)
}

func accountDTO(a *store.AccountRecord) map[string]any {
	if a == nil {
		return nil
	}
	return map[string]any{
		"id":         a.ID,
		"name":       a.Name,
		"kind":       a.Kind,
		"roles":      a.Roles,
		"team":       a.Team,
		"department": a.Department,
		"region":     a.Region,
		"status":     a.Status,
	}
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeBastionError(w http.ResponseWriter, be *berr.BastionError) {
	status := be.HTTPStatus
	if status == 0 {
		status = berr.StatusFor(be.Code)
	}
	writeJSON(w, status, map[string]any{"error": be})
}

func writeError(w http.ResponseWriter, err error) {
	if be, ok := berr.AsBastionError(err); ok {
		writeBastionError(w, be)
		return
	}
	writeBastionError(w, berr.New(berr.CodeExecutionFailed, err.Error()))
}

func randomHex(nBytes int) string {
	b := make([]byte, nBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func ptrTime(t time.Time) *time.Time { return &t }

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

// Keep unused policy import out unless used explicitly in helpers
var _ = policy.MaxRules
