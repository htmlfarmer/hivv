import pathlib
p = pathlib.Path('api/server.js')
s = p.read_text()
anchor = "app.put('/api/keys/:id', requireAuth, csrfValidate, async (req, res) => {"
block = pathlib.Path('_access_door.txt').read_text()
assert s.count(anchor) == 1, 'the PUT anchor not found'
s = s.replace(anchor, block + anchor)

old = '    const { share_pct, share_max_tokens_per_day } = req.body || {};'
new = '    const { share_pct, share_max_tokens_per_day, access_scope, share_to } = req.body || {};'
i = s.rindex(old)
s = s[:i] + new + s[i + len(old):]

old2 = ('              share_pct, share_max_tokens_per_day,' + chr(10)
        + '              max_requests_per_hour, max_tokens_per_day, max_tokens_per_month, model_deny },')
new2 = ('              share_pct, share_max_tokens_per_day, access_scope, share_to,' + chr(10)
        + '              max_requests_per_hour, max_tokens_per_day, max_tokens_per_month, model_deny },')
assert s.count(old2) == 1, 'the validateDonation call not found'
s = s.replace(old2, new2)

old3 = ('                 share_pct, share_max_tokens_per_day,' + chr(10)
        + '                 max_tokens_per_month, model_deny, usage_token)')
new3 = ('                 share_pct, share_max_tokens_per_day,' + chr(10)
        + '                 access_scope, share_to,' + chr(10)
        + '                 max_tokens_per_month, model_deny, usage_token)')
assert s.count(old3) == 1, 'the INSERT columns not found'
s = s.replace(old3, new3)

old4 = '             plan.share_pct, plan.share_max_tokens_per_day]'
new4 = ('             plan.share_pct, plan.share_max_tokens_per_day,' + chr(10)
        + '             plan.access_scope, plan.share_to]')
assert s.count(old4) == 1, 'the INSERT params not found'
s = s.replace(old4, new4)

p.write_text(s)
print('the access door is in and the donation carries the scope')
