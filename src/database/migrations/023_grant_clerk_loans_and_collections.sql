-- Migration 023: Grant loans and collections permissions to clerk role
-- ---------------------------------------------------------------------------

-- Ensure permissions exist in permission catalog table
INSERT INTO permission (code, label, module)
VALUES
  ('loans.read', 'Read loans', 'loans'),
  ('loans.write', 'Write loans', 'loans'),
  ('loans.approve', 'Approve loans', 'loans'),
  ('collections.read', 'Read collections', 'collections'),
  ('collections.write', 'Write collections', 'collections')
ON CONFLICT (code) DO NOTHING;

-- Grant permissions to clerk role in role_permission matrix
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

-- Grant permissions to cashier role in role_permission matrix
INSERT INTO role_permission (role_id, permission_id)
SELECT r.id, p.id
  FROM role r
  CROSS JOIN permission p
 WHERE r.code = 'cashier'
   AND p.code IN (
     'loans.read',
     'loans.write',
     'collections.read',
     'collections.write'
   )
ON CONFLICT DO NOTHING;
