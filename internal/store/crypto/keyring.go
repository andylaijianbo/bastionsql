package crypto

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
)

const envelopePrefix = "v1:"

// KeyRing provides versioned AES-256-GCM envelope encryption with seamless key rotation.
type KeyRing struct {
	mu       sync.RWMutex
	activeID string
	keys     map[string][]byte
}

// NewKeyRing creates a KeyRing with an initial active key derived via SHA-256 to 32 bytes.
func NewKeyRing(activeID string, activeSecret []byte) (*KeyRing, error) {
	if strings.TrimSpace(activeID) == "" {
		activeID = "k1"
	}
	if len(activeSecret) == 0 {
		return nil, errors.New("active secret key must not be empty")
	}
	derived := derive32(activeSecret)
	return &KeyRing{
		activeID: activeID,
		keys: map[string][]byte{
			activeID: derived,
		},
	}, nil
}

// AddKey registers a historical or new key ID for decryption/rotation.
func (kr *KeyRing) AddKey(keyID string, secret []byte) error {
	if strings.TrimSpace(keyID) == "" || len(secret) == 0 {
		return errors.New("keyID and secret are required")
	}
	kr.mu.Lock()
	defer kr.mu.Unlock()
	kr.keys[keyID] = derive32(secret)
	return nil
}

// RotateActive promotes keyID (registering secret) as the active encryption key.
func (kr *KeyRing) RotateActive(keyID string, secret []byte) error {
	if strings.TrimSpace(keyID) == "" || len(secret) == 0 {
		return errors.New("keyID and secret are required")
	}
	kr.mu.Lock()
	defer kr.mu.Unlock()
	kr.keys[keyID] = derive32(secret)
	kr.activeID = keyID
	return nil
}

// ActiveKeyID returns the currently active key identifier.
func (kr *KeyRing) ActiveKeyID() string {
	kr.mu.RLock()
	defer kr.mu.RUnlock()
	return kr.activeID
}

// Encrypt seals plaintext using the active AES-256-GCM key as v1:<keyID>:<base64(nonce|ct)>.
func (kr *KeyRing) Encrypt(plaintext []byte) (string, error) {
	kr.mu.RLock()
	keyID := kr.activeID
	key := kr.keys[keyID]
	kr.mu.RUnlock()

	if len(key) != 32 {
		return "", errors.New("active key is not configured")
	}

	block, err := aes.NewCipher(key)
	if err != nil {
		return "", fmt.Errorf("aes cipher: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", fmt.Errorf("aes gcm: %w", err)
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", fmt.Errorf("nonce rand: %w", err)
	}
	sealed := gcm.Seal(nonce, nonce, plaintext, []byte(keyID))
	return envelopePrefix + keyID + ":" + base64.StdEncoding.EncodeToString(sealed), nil
}

// Decrypt opens an envelope encrypted with any key registered in the KeyRing.
func (kr *KeyRing) Decrypt(envelope string) ([]byte, string, error) {
	if !strings.HasPrefix(envelope, envelopePrefix) {
		return nil, "", errors.New("invalid envelope format")
	}
	rest := strings.TrimPrefix(envelope, envelopePrefix)
	idx := strings.IndexByte(rest, ':')
	if idx <= 0 {
		return nil, "", errors.New("missing keyID in envelope")
	}
	keyID := rest[:idx]
	encoded := rest[idx+1:]

	kr.mu.RLock()
	key, ok := kr.keys[keyID]
	kr.mu.RUnlock()
	if !ok {
		return nil, keyID, fmt.Errorf("unknown keyID %q", keyID)
	}

	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return nil, keyID, fmt.Errorf("decode envelope payload: %w", err)
	}

	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, keyID, fmt.Errorf("aes cipher: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, keyID, fmt.Errorf("aes gcm: %w", err)
	}
	if len(raw) < gcm.NonceSize() {
		return nil, keyID, errors.New("envelope payload truncated")
	}
	nonce := raw[:gcm.NonceSize()]
	ct := raw[gcm.NonceSize():]
	pt, err := gcm.Open(nil, nonce, ct, []byte(keyID))
	if err != nil {
		return nil, keyID, fmt.Errorf("decrypt envelope: %w", err)
	}
	return pt, keyID, nil
}

// ReEncrypt decrypts envelope and seals it under the currently active key if needed.
func (kr *KeyRing) ReEncrypt(envelope string) (string, bool, error) {
	pt, keyID, err := kr.Decrypt(envelope)
	if err != nil {
		return "", false, err
	}
	if keyID == kr.ActiveKeyID() {
		return envelope, false, nil
	}
	next, err := kr.Encrypt(pt)
	if err != nil {
		return "", false, err
	}
	return next, true, nil
}

func derive32(secret []byte) []byte {
	sum := sha256.Sum256(secret)
	out := make([]byte, 32)
	copy(out, sum[:])
	return out
}
