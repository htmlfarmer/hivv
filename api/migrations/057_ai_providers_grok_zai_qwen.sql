-- 057 - XAI (Grok), Z.AI (Zhipu) and ALIBABA (Qwen): three providers the
-- registry knew nothing about.
--
-- A provider that cannot be given a key is a provider that cannot work.
-- XAI was ABSENT from every table - not the registry, not the DB, not the
-- detector - so "hivv key xai-..." could never have found it. Z.AI existed
-- only as the Chinese host (zhipu -> open.bigmodel.cn); the international
-- one (api.z.ai) is a different product with its own key shape. Qwen was
-- routable but its key is sk- like OpenAI's, so the detector had no way to
-- tell them apart and had to walk the whole candidate list.
--
-- The three rows below make them DONATABLE (the hub binds a key to a
-- provider row) and routable. The prices are the published per-MTok list
-- prices, so the cost factor sees the truth: a key that costs money must
-- not be treated as free.
--
-- Idempotent: ON CONFLICT (name) DO NOTHING, and the UPDATEs below only
-- fill in what is missing, so a re-run never rewrites a price an
-- operator changed.

INSERT INTO ai_providers
    (name, display_name, api_format, default_endpoint, is_cloud, requires_endpoint,
     is_active, cost_in_per_mtok, cost_out_per_mtok)
VALUES
    ('xai',      'xAI (Grok)',     'openai', 'https://api.x.ai/v1/chat/completions',                           TRUE, FALSE, TRUE, 3, 15),
    ('z_ai',     'Z.AI (GLM)',     'openai', 'https://api.z.ai/api/paas/v4/chat/completions',                   TRUE, FALSE, TRUE, 0.6, 2.2),
    ('alibaba',  'Alibaba (Qwen)', 'openai', 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', TRUE, FALSE, TRUE, 0.4, 1.2)
ON CONFLICT (name) DO NOTHING;

-- A provider row that exists but was seeded without an endpoint is a row
-- the router cannot call. The UPDATE only fills in what is missing; it
-- never overwrites an operator's own endpoint.
UPDATE ai_providers
   SET default_endpoint = 'https://api.x.ai/v1/chat/completions'
 WHERE name = 'xai'
   AND (default_endpoint IS NULL OR default_endpoint = '');

UPDATE ai_providers
   SET default_endpoint = 'https://api.z.ai/api/paas/v4/chat/completions'
 WHERE name = 'z_ai'
   AND (default_endpoint IS NULL OR default_endpoint = '');

UPDATE ai_providers
   SET default_endpoint = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'
 WHERE name = 'alibaba'
   AND (default_endpoint IS NULL OR default_endpoint = '');

-- The models each serves, so the route factors can rank them and
-- "hivv models" can name them. Only filled in when empty.
UPDATE ai_providers
   SET supported_models = '["grok-4", "grok-4-fast", "grok-3", "grok-3-mini", "grok-2-image"]'
 WHERE name = 'xai'
   AND (supported_models IS NULL OR supported_models = '[]');

UPDATE ai_providers
   SET supported_models = '["glm-4.5", "glm-4.5-air", "glm-4.5-flash", "glm-4.5v", "glm-4.6"]'
 WHERE name = 'z_ai'
   AND (supported_models IS NULL OR supported_models = '[]');

UPDATE ai_providers
   SET supported_models = '["qwen-max", "qwen-plus", "qwen-turbo", "qwen3-max", "qwen3-coder-plus"]'
 WHERE name = 'alibaba'
   AND (supported_models IS NULL OR supported_models = '[]');
