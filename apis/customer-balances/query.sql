SELECT
  a.account_id,
  a.account_type,
  a.currency,
  coalesce(sum(t.amount), 0) AS balance,
  max(t.posted_at) AS last_transaction_at
FROM accounts a
LEFT JOIN transactions t
  ON t.account_id = a.account_id
  AND t.status = 'POSTED'
WHERE a.customer_id = :customerId
GROUP BY a.account_id, a.account_type, a.currency
ORDER BY a.account_type, a.account_id
