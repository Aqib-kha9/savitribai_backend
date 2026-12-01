-- Migration 026: Grant cashier permissions for loans, collections, and withdrawals
-- ---------------------------------------------------------------------------

INSERT INTO permission (code, description)
VALUES
  ('loans.read', 'View loan applications, loans, schedules, and repayments'),
  ('loans.write', 'Create loan applications, record repayments'),
  ('loans.approve', 'Recommend and approve loans within limits'),
  ('withdrawals.read', 'View withdrawal requests and history'),
  ('withdrawals.create', 'Create withdrawal requests'),
  ('withdrawals.approve', 'Approve regular withdrawal requests (up to ₹2,00,000)'),
  ('collections.read', 'View collections and agent submissions'),
  ('collections.write', 'Submit and review collections')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permission (role_id, permission_id)
SELECT r.id, p.id
  FROM role r
  CROSS JOIN permission p
 WHERE r.code = 'cashier'
   AND p.code IN (
     'customers.read',
     'customers.write',
     'deposits.read',
     'deposits.write',
     'loans.read',
     'loans.write',
     'loans.approve',
     'withdrawals.read',
     'withdrawals.create',
     'withdrawals.approve',
     'collections.read',
     'collections.write',
     'reconciliation.read',
     'reconciliation.write',
     'reports.read',
     'agents.read'
   )
ON CONFLICT DO NOTHING;
