import pathlib
p = pathlib.Path('PUSHLOG.md')
s = p.read_text()
old = '- **Learned:** (1) **A number that is always zero is a shape, not a measurement**',
new = '''- **Learned:** (0) **Retiring by ID is not the same as retiring** — the local
  file knows one id and the hive may hold another it never learned about, so
  a rotation retired the known row and left a live one behind. The hub now
  takes the NAME and retires every live row of it (and only the owner's).
  (1) **A number that is always zero is a shape, not a measurement**',
assert s.count(old) == 1, 'the learned anchor not found'
s = s.replace(old, new)
p.write_text(s)
print('the pushlog notes it')
