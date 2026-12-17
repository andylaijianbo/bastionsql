ALTER TABLE access_requests ADD COLUMN requested_expires_at TIMESTAMPTZ;
CREATE UNIQUE INDEX idx_access_pending_renewal ON access_requests(binding_id)
WHERE state = 'PENDING' AND requested_expires_at IS NOT NULL;
