import pathlib
p = pathlib.Path('api/migrations/056_ai_key_access.sql')
s = p.read_text()
old = '''-- Every key that predates this migration is the owner's alone.
UPDATE ai_keys SET access_scope = 'owner' WHERE access_scope IS NULL;'''
new = '''-- Every key that predates this migration is the owner's alone — UNLESS it
-- already carried a share, which meant 'the hive may use this, up to that
-- ceiling'. Preserving THAT meaning is the point: a migration must not
-- quietly narrow a key the operator already opened.
UPDATE ai_keys SET access_scope = 'owner' WHERE access_scope IS NULL AND COALESCE(share_pct, 0) = 0;
UPDATE ai_keys SET access_scope = 'hive'  WHERE access_scope IS NULL AND COALESCE(share_pct, 0) > 0;'''
assert s.count(old) == 1, 'the default line not found'
s = s.replace(old, new)
p.write_text(s)
print('the migration preserves the meaning of the existing rows')
