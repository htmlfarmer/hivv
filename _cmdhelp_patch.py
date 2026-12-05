import pathlib
p = pathlib.Path('public_html/hivv-cli.py')
s = p.read_text()

old = '''  usage: hivv keys list | status <name> | add <url|provider> | remove <name> |
                share <name> [pct] | privacy <name> <private|shared> |
                probe <name> | export <name> | wire | rotate-hivv
  alias: hivv setup keys — the same flow, one word shorter
  status shows the LIVE numbers: yours, the hives, the ceiling, what is left.
'''
new = '''  usage: hivv keys list | status [name] | add <url|provider> | remove <name> |
                share <name> [pct] | privacy <name> <private|shared> |
                access <name> owner|hive|list | grant <name> <principal> |
                revoke <name> <principal> | who <name> |
                probe <name> | export <name> | wire | rotate-hivv
  alias: hivv setup keys — the same flow, one word shorter
  status shows the LIVE numbers: yours, the hives, the ceiling, what is left.
  status --watch re-reads them every 5s; with no name it shows EVERY key.
  access says WHO may spend it: owner (only you), hive (bounded by your
  share), or list (exactly the principals you named).
'''
assert s.count(old) == 1, 'the command help not found'
s = s.replace(old, new)
p.write_text(s)
print('the command help knows the verbs')
