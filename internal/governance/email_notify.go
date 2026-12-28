package governance

import (
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net"
	"net/mail"
	"net/smtp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/andylaijianbo/bastionsql/internal/kernel/ids"
	"github.com/andylaijianbo/bastionsql/internal/store"
)

// EmailConfig describes the SMTP fallback channel. It is enabled only when
// Addr, From and at least one valid recipient are configured.
type EmailConfig struct {
	Addr, Username, Password, From string
	To                             []string
	Events                         []string
	BaseURL                        string
}

// EmailNotifier sends human-readable event emails over SMTP. It reuses the
// same event patterns as webhooks and never forwards raw event payloads.
type EmailNotifier struct {
	cfg     EmailConfig
	store   store.Store
	owner   string
	queue   chan store.DomainEvent
	dropped atomic.Uint64
	ctx     context.Context
	cancel  context.CancelFunc
	stop    chan struct{}
	done    chan struct{}
	wg      sync.WaitGroup
	close   sync.Once
}

// NewEmailNotifier starts the notifier, or returns nil when email is not
// configured. Invalid recipients are dropped; an invalid configuration is
// rejected by ValidateEmailConfig at startup.
func NewEmailNotifier(st store.Store, cfg EmailConfig) *EmailNotifier {
	if st == nil || strings.TrimSpace(cfg.Addr) == "" || strings.TrimSpace(cfg.From) == "" || len(cfg.To) == 0 {
		return nil
	}
	normalized, err := normalizeEmailConfig(cfg)
	if err != nil {
		slog.Warn("Email notifications disabled", "error", err)
		return nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	n := &EmailNotifier{
		cfg:    normalized,
		store:  st,
		owner:  ids.New("mail_", 16),
		queue:  make(chan store.DomainEvent, 64),
		ctx:    ctx,
		cancel: cancel,
		stop:   make(chan struct{}),
		done:   make(chan struct{}),
	}
	if bus := st.EventBus(); bus != nil {
		if ch, err := bus.Subscribe(ctx); err == nil && ch != nil {
			n.wg.Add(1)
			go n.worker()
			go n.run(ch)
			return n
		}
	}
	cancel()
	return nil
}

// ValidateEmailConfig reports a clear startup error for a partially configured
// SMTP channel.
func ValidateEmailConfig(cfg EmailConfig) error {
	_, err := normalizeEmailConfig(cfg)
	return err
}

func normalizeEmailConfig(cfg EmailConfig) (EmailConfig, error) {
	cfg.Addr = strings.TrimSpace(cfg.Addr)
	cfg.From = strings.TrimSpace(cfg.From)
	if (cfg.Addr == "") != (cfg.From == "") {
		return cfg, fmt.Errorf("BASTION_SMTP_ADDR and BASTION_SMTP_FROM must be set together")
	}
	if cfg.Addr == "" {
		return cfg, nil
	}
	if _, _, err := net.SplitHostPort(cfg.Addr); err != nil {
		return cfg, fmt.Errorf("BASTION_SMTP_ADDR must be host:port")
	}
	if _, err := mail.ParseAddress(cfg.From); err != nil {
		return cfg, fmt.Errorf("BASTION_SMTP_FROM is not a valid address")
	}
	to := make([]string, 0, len(cfg.To))
	for _, raw := range cfg.To {
		addr, err := mail.ParseAddress(strings.TrimSpace(raw))
		if err != nil {
			continue
		}
		to = append(to, addr.Address)
	}
	if len(to) == 0 {
		return cfg, fmt.Errorf("BASTION_NOTIFY_EMAILS has no valid recipients")
	}
	cfg.To = to
	if err := ValidateNotificationEvents(cfg.Events); err != nil {
		return cfg, err
	}
	return cfg, nil
}

func (n *EmailNotifier) Close() {
	if n == nil {
		return
	}
	n.close.Do(func() {
		n.cancel()
		close(n.stop)
		<-n.done
		n.wg.Wait()
	})
}

func (n *EmailNotifier) run(events <-chan store.DomainEvent) {
	defer close(n.done)
	for {
		select {
		case <-n.stop:
			return
		case ev, ok := <-events:
			if !ok {
				return
			}
			if !webhookMatchesEvent(n.cfg.Events, ev.Type) {
				continue
			}
			select {
			case n.queue <- ev:
			default:
				dropped := n.dropped.Add(1)
				slog.Warn("Email notification queue full; event dropped", "event", ev.Type, "droppedTotal", dropped)
			}
		}
	}
}

func (n *EmailNotifier) worker() {
	defer n.wg.Done()
	for {
		select {
		case <-n.stop:
			return
		case ev := <-n.queue:
			n.send(ev)
		}
	}
}

func (n *EmailNotifier) send(ev store.DomainEvent) {
	ev.EnsureID()
	deliveryKey := "email:" + ev.ID
	if n.store != nil {
		now := time.Now().UTC()
		ok, err := n.store.ClaimWebhookDelivery(n.ctx, store.WebhookDeliveryRecord{
			DeliveryKey: deliveryKey,
			WebhookID:   "email",
			EventID:     ev.ID,
			EventType:   ev.Type,
			Owner:       n.owner,
		}, now, now.Add(webhookLeaseTTL))
		if err != nil {
			if n.ctx.Err() != nil {
				return
			}
		} else if !ok {
			return
		}
	}
	nb := BuildNotification(ev, n.cfg.BaseURL)
	var body strings.Builder
	body.WriteString(nb.Title)
	body.WriteString("\n")
	for _, line := range nb.Lines {
		body.WriteString(line.Label)
		body.WriteString(": ")
		body.WriteString(line.Value)
		body.WriteString("\n")
	}
	if nb.URL != "" {
		body.WriteString("\nOpen in BastionSQL: ")
		body.WriteString(nb.URL)
		body.WriteString("\n")
	}
	subject := "[BastionSQL] " + nb.Title
	outcome := "failed"
	for attempt := 1; attempt <= 3; attempt++ {
		if err := sendSMTPContext(n.ctx, n.cfg, subject, body.String()); err == nil {
			outcome = "delivered"
			break
		} else if attempt == 3 {
			slog.Warn("Email notification delivery failed", "event", ev.Type, "attempts", attempt, "error", err)
			break
		}
		select {
		case <-time.After(time.Duration(attempt) * 250 * time.Millisecond):
		case <-n.stop:
			return
		}
	}
	if n.store != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = n.store.CompleteWebhookDelivery(ctx, deliveryKey, n.owner, outcome, time.Now().UTC())
		cancel()
	}
}

func sendSMTP(cfg EmailConfig, subject, body string) error {
	return sendSMTPContext(context.Background(), cfg, subject, body)
}

func sendSMTPContext(ctx context.Context, cfg EmailConfig, subject, body string) error {
	host, _, _ := net.SplitHostPort(cfg.Addr)
	dialer := &net.Dialer{Timeout: 10 * time.Second}
	conn, err := dialer.DialContext(ctx, "tcp", cfg.Addr)
	if err != nil {
		return err
	}
	_ = conn.SetDeadline(time.Now().Add(20 * time.Second))
	client, err := smtp.NewClient(conn, host)
	if err != nil {
		_ = conn.Close()
		return err
	}
	defer client.Close()
	if ok, _ := client.Extension("STARTTLS"); ok {
		if err := client.StartTLS(&tls.Config{ServerName: host, MinVersion: tls.VersionTLS12}); err != nil {
			return err
		}
	}
	if cfg.Username != "" {
		if err := client.Auth(smtp.PlainAuth("", cfg.Username, cfg.Password, host)); err != nil {
			return err
		}
	}
	if err := client.Mail(cfg.From); err != nil {
		return err
	}
	for _, to := range cfg.To {
		if err := client.Rcpt(to); err != nil {
			return err
		}
	}
	w, err := client.Data()
	if err != nil {
		return err
	}
	encodedSubject := mime.QEncoding.Encode("utf-8", subject)
	msg := "From: " + cfg.From + "\r\n" +
		"To: " + strings.Join(cfg.To, ", ") + "\r\n" +
		"Subject: " + encodedSubject + "\r\n" +
		"Date: " + time.Now().UTC().Format(time.RFC1123Z) + "\r\n" +
		"MIME-Version: 1.0\r\n" +
		"Content-Type: text/plain; charset=UTF-8\r\n\r\n" + body
	if _, err := io.WriteString(w, msg); err != nil {
		_ = w.Close()
		return err
	}
	if err := w.Close(); err != nil {
		return err
	}
	return client.Quit()
}
