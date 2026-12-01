-- Migration 023: Grant loans and collections permissions to clerk role
-- ---------------------------------------------------------------------------

INSERT INTO permission (code, description)
VALUES
  ('loans.read', 'View loan applications, loans, schedules, and repayments'),
  ('loans.write', 'Create loan applications, record repayments'),
  ('loans.approve', 'Recommend and approve loans within limits'),
  ('collections.read', 'View collections and agent submissions'),
  ('collections.write', 'Submit and review collections')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permission (role_id, permission_id)
SELECT r.id, p.id
  FROM role r
  CROSS JOIN permission p
 WHERE r.code = 'clerk'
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
     'collections.read',
     'collections.write',
     'reports.read',
     'agents.read'
   )
ON CONFLICT DO NOTHING;
