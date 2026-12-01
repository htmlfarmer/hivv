-- Migration 045: HIVV FREE POOLS, wave two - the providers that have no
-- account yet. Plan: HIVV_FREE_POOLS_PLAN.md 14.1.
--
-- A search of what else offers free inference, and then a REACHABILITY PROBE
-- of every candidate FROM THIS BOX (not from a blog post): each row below is
-- an endpoint the hive actually reached and got a real answer from - a model
-- catalogue, or an honest "your key is wrong". A candidate whose endpoint
-- 404'd, or whose inference path was decommissioned, is NOT here.
--
-- The two whose MODEL CATALOGUE is public (novita, sambanova) were read live
-- and their model lists are the real ones. The rest carry a curated list,
-- because their catalogues need a key to read.
--
-- ⚠ THE PRIVILEGE OF A FREE TIER IS NOT THE SAME AS A STANDING FREE TIER.
--   access='free'  is a standing free tier you can rely on
--   access='trial' is credits on a new account, or a trial tier
-- The page and the CLI print that difference, because it decides whether a
-- pool is CAPACITY or a ONE-OFF.
--
-- Every one of them is OpenAI-compatible, so ONE adapter covers all of them.

INSERT INTO ai_providers (name, display_name, api_format, default_endpoint, is_cloud, requires_endpoint, is_active, cost_in_per_mtok, cost_out_per_mtok)
VALUES
    ('sambanova', 'SambaNova', 'openai', 'https://api.sambanova.ai/v1/chat/completions', TRUE, FALSE, TRUE, 0, 0),
    ('novita', 'Novita AI', 'openai', 'https://api.novita.ai/v3/openai/chat/completions', TRUE, FALSE, TRUE, 0, 0),
    ('chutes', 'Chutes', 'openai', 'https://llm.chutes.ai/v1/chat/completions', TRUE, FALSE, TRUE, 0, 0),
    ('deepinfra', 'DeepInfra', 'openai', 'https://api.deepinfra.com/v1/openai/chat/completions', TRUE, FALSE, TRUE, 0, 0),
    ('nebius', 'Nebius Studio', 'openai', 'https://api.studio.nebius.ai/v1/chat/completions', TRUE, FALSE, TRUE, 0, 0),
    ('baseten', 'Baseten', 'openai', 'https://inference.baseten.co/v1/chat/completions', TRUE, FALSE, TRUE, 0, 0),
    ('replicate', 'Replicate', 'openai', 'https://api.replicate.com/v1/chat/completions', TRUE, FALSE, TRUE, 0, 0),
    ('scaleway', 'Scaleway', 'openai', 'https://api.scaleway.com/v1/chat/completions', TRUE, FALSE, TRUE, 0, 0),
    ('upstage', 'Upstage', 'openai', 'https://api.upstage.ai/v1/chat/completions', TRUE, FALSE, TRUE, 0, 0),
    ('fireworks', 'Fireworks AI', 'openai', 'https://api.fireworks.ai/inference/v1/chat/completions', TRUE, FALSE, TRUE, 0, 0),
    ('ai21', 'AI21', 'openai', 'https://api.ai21.com/studio/v1/chat/completions', TRUE, FALSE, TRUE, 0, 0),
    ('zhipu', 'Zhipu / Z.ai (GLM)', 'openai', 'https://open.bigmodel.cn/api/paas/v4/chat/completions', TRUE, FALSE, TRUE, 0, 0),
    ('stepfun', 'StepFun', 'openai', 'https://api.stepfun.com/v1/chat/completions', TRUE, FALSE, TRUE, 0, 0),
    ('moonshot', 'Moonshot (Kimi)', 'openai', 'https://api.moonshot.cn/v1/chat/completions', TRUE, FALSE, TRUE, 0, 0),
    ('vercel', 'Vercel AI Gateway', 'openai', 'https://ai-gateway.vercel.sh/v1/chat/completions', TRUE, FALSE, TRUE, 0, 0),
    ('portkey', 'Portkey', 'openai', 'https://api.portkey.ai/v1/chat/completions', TRUE, FALSE, TRUE, 0, 0),
    ('ovh', 'OVHcloud AI Endpoints', 'openai', 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions', TRUE, FALSE, TRUE, 0, 0)
ON CONFLICT (name) DO NOTHING;
