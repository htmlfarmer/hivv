// Probe every pool's chat endpoint with a DUMMY credential and report what
// answers. A provider that ignores the key is a provider we can test today.
const fp = require('./lib/free-pools');
const adapters = require('./lib/free-pools-adapters');

const QUESTION = [{ role: 'user', content: 'Reply with the single word: ok' }];

(async () => {
    const rows = [];
    for (const pool of fp.allPools()) {
        const vars = { account_id: process.env.CLOUDFLARE_ACCOUNT_ID || '' };
        const model = (pool.models && pool.models[0] && pool.models[0].id) || null;
        const url = fp.chatUrl(pool.id, model, vars);
        if (!url) { rows.push([pool.id, 'NO URL', '']); continue; }
        const adapter = adapters.adapterFor(pool.wire);
        const spec = adapter.buildRequest({
            url, model, messages: QUESTION, stream: false,
            tools: null, toolChoice: null, gen: { max_tokens: 16 },
            pool: { ...pool, account_id: vars.account_id },
            keyValue: 'dummy-not-a-real-key',
        });
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 25000);
        let verdict = '?';
        let detail = '';
        try {
            const resp = await fetch(spec.url, {
                method: 'POST', headers: spec.headers, body: spec.body, signal: ctrl.signal,
            });
            const text = await resp.text();
            if (resp.ok) {
                let json = null;
                try { json = JSON.parse(text); } catch (e) { json = null; }
                const parsed = json ? adapter.parseBody(json) : null;
                if (parsed && parsed.content) {
                    verdict = 'ANSWERS';
                    detail = JSON.stringify(parsed.content).slice(0, 60);
                } else {
                    verdict = 'HTTP ' + resp.status;
                    detail = text.slice(0, 60);
                }
            } else {
                verdict = 'HTTP ' + resp.status;
                let msg = text.slice(0, 90).replace(/\s+/g, ' ');
                try {
                    const j = JSON.parse(text);
                    msg = (j.error && (j.error.message || j.error.code)) || j.message || msg;
                } catch (e) { /* not json */ }
                detail = String(msg).slice(0, 80);
            }
        } catch (e) {
            verdict = 'ERR';
            detail = String(e && e.message ? e.message : e).slice(0, 70);
        } finally {
            clearTimeout(timer);
        }
        rows.push([pool.id, verdict, detail]);
        console.log(pool.id.padEnd(15), verdict.padEnd(14), detail);
    }
    console.log('\n=== ANSWERS WITHOUT A REAL KEY ===');
    for (const r of rows) if (r[1] === 'ANSWERS') console.log('  ', r[0]);
})();
