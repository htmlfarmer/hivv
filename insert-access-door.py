import pathlib
p = pathlib.Path('api/server.js')
s = p.read_text()
anchor = "app.put('/api/keys/:id', requireAuth, csrfValidate, async (req, res) => {"
block = pathlib.Path('_access_door.txt').read_text()
assert s.count(anchor) == 1, 'the PUT anchor not found'
s = s.replace(anchor, block + anchor)

# ── the donation: accept the access scope ────────────────────────────────
old = '            share_pct, share_max_tokens_per_day } = req.body || {};'
new = ('            share_pct, share_max_tokens_per_day,'
       + chr(10)
       + '            access_scope, share_to } = req.body || {};')
assert s.count(old) == 1, 'the donate destructure not found'
s = s.replace(old, new)

old2 = '              share_pct, share_max_tokens_per_day },'
new2 = ('              share_pct, share_max_tokens_per_day,'
        + chr(10)
        + '              access_scope, share_to },')
assert s.count(old2) == 1, 'the validateDonation call not found'
s = s.replace(old2, new2)

# ── the INSERT: store the access scope ───────────────────────────────────
old3 = '                 share_pct, share_max_tokens_per_day)'
new3 = ('                 share_pct, share_max_tokens_per_day,'
        + chr(10)
        + '                 access_scope, share_to)')
assert s.count(old3) == 1, 'the INSERT columns not found'
s = s.replace(old3, new3)

old4 = '             plan.share_pct, plan.share_max_tokens_per_day]'
new4 = ('             plan.share_pct, plan.share_max_tokens_per_day,'
        + chr(10)
        + '             plan.access_scope, plan.share_to]')
assert s.count(old4) == 1, 'the INSERT params not found'
s = s.replace(old4, new4)

p.write_text(s)
print('the access door is in and the donation carries the scope')
