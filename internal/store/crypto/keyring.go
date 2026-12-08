package crypto

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
)

const envelopePrefix = "v1:"

type keyEntry struct {
	raw [32]byte
	gcm cipher.AEAD
}

type KeyRing struct {
	mu       sync.RWMutex
	activeID string
	keys     map[string]keyEntry
}

func NewKeyRing(activeID string, activeSecret []byte) (*KeyRing, error) {
	if strings.TrimSpace(activeID) == "" {
		activeID = "k1"
	}
	entry, err := makeKeyEntry(activeID, activeSecret)
	if err != nil {
		return nil, err
	}
	return &KeyRing{activeID: activeID, keys: map[string]keyEntry{activeID: entry}}, nil
}

func (kr *KeyRing) AddKey(keyID string, secret []byte) error    { return kr.registerKey(keyID, secret, false) }
func (kr *KeyRing) RotateActive(keyID string, secret []byte) error { return kr.registerKey(keyID, secret, true) }

func (kr *KeyRing) registerKey(keyID string, secret []byte, promote bool) error {
	entry, err := makeKeyEntry(keyID, secret)
	if err != nil {
		return err
	}
	kr.mu.Lock()
	defer kr.mu.Unlock()
	if ex, ok := kr.keys[keyID]; ok && subtle.ConstantTimeCompare(ex.raw[:], entry.raw[:]) != 1 {
		return fmt.Errorf("keyID %q already exists with a different secret", keyID)
	}
	kr.keys[keyID] = entry
	if promote {
		kr.activeID = keyID
	}
	return nil
}

func (kr *KeyRing) ActiveKeyID() string { kr.mu.RLock(); id := kr.activeID; kr.mu.RUnlock(); return id }

func (kr *KeyRing) sealWithActive(pt []byte) (string, error) {
	kr.mu.RLock()
	keyID := kr.activeID
	entry, ok := kr.keys[keyID]
	kr.mu.RUnlock()
	if !ok || entry.gcm == nil {
		return "", errors.New("active key is not configured")
	}
	nonce := make([]byte, entry.gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", fmt.Errorf("read nonce: %w", err)
	}
	buf := make([]byte, len(nonce), len(nonce)+len(pt)+entry.gcm.Overhead())
	copy(buf, nonce)
	return envelopePrefix + keyID + ":" + base64.RawURLEncoding.EncodeToString(entry.gcm.Seal(buf, nonce, pt, nil)), nil
}

func (kr *KeyRing) Encrypt(plaintext []byte) (string, error) { return kr.sealWithActive(plaintext) }

func (kr *KeyRing) Decrypt(token string) ([]byte, string, error) {
	if !strings.HasPrefix(token, envelopePrefix) {
		return nil, "", errors.New("invalid cipher envelope prefix")
	}
	rest := strings.TrimPrefix(token, envelopePrefix)
	idx := strings.IndexByte(rest, ':')
	if idx <= 0 || idx+1 >= len(rest) {
		return nil, "", errors.New("malformed cipher envelope")
	}
	keyID := rest[:idx]
	kr.mu.RLock()
	entry, ok := kr.keys[keyID]
	kr.mu.RUnlock()
	if !ok || entry.gcm == nil {
		return nil, "", fmt.Errorf("unknown decryption keyId %q", keyID)
	}
	raw, err := base64.RawURLEncoding.DecodeString(rest[idx+1:])
	if err != nil {
		return nil, "", fmt.Errorf("decode envelope payload: %w", err)
	}
	if ns := entry.gcm.NonceSize(); len(raw) < ns {
		return nil, "", errors.New("cipher payload truncated")
	} else if pt, err := entry.gcm.Open(nil, raw[:ns], raw[ns:], nil); err != nil {
		return nil, "", fmt.Errorf("decrypt with keyId %q failed: %w", keyID, err)
	} else {
		return pt, keyID, nil
	}
}

func (kr *KeyRing) ReEncrypt(token string) (string, bool, error) {
	pt, keyID, err := kr.Decrypt(token)
	if err != nil {
		return "", false, err
	}
	if keyID == kr.ActiveKeyID() {
		return token, false, nil
	}
	sealed, err := kr.sealWithActive(pt)
	return sealed, err == nil, err
}

func makeKeyEntry(keyID string, secret []byte) (keyEntry, error) {
	if keyID == "" || strings.ContainsRune(keyID, ':') || len(secret) == 0 {
		return keyEntry{}, fmt.Errorf("invalid keyID %q or empty encryption secret", keyID)
	}
	sum := sha256.Sum256(secret)
	block, err := aes.NewCipher(sum[:])
	if err != nil {
		return keyEntry{}, fmt.Errorf("init AES cipher: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return keyEntry{}, fmt.Errorf("init GCM: %w", err)
	}
	return keyEntry{raw: sum, gcm: gcm}, nil
}
