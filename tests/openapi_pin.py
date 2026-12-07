
# GENERATED PIN — see tests/test_openapi_drift.py for why this exists.
# openapi.yaml is a CURATED PUBLIC surface (39 of 504 registered paths), so
# it can never be 'generated from the routes': emitting every route would explode a
# 39-path surface to 504 and destroy the design test_api_contract.py documents.
# What CAN rot silently is shrinkage — an endpoint quietly dropped from the
# spec while the code still serves it. This pin stops that: changing the
# documented set must be a deliberate edit HERE, with a reason.
DOCUMENTED_PATHS = frozenset({
    '/api/a2a',
    '/api/a2a/agent-card',
    '/api/agents/{node_id}/inbox',
    '/api/agents/{node_id}/inbox/ack',
    '/api/auth/csrf-token',
    '/api/auth/login',
    '/api/auth/logout',
    '/api/auth/me',
    '/api/auth/register',
    '/api/bridge/allowance',
    '/api/bridge/bridges',
    '/api/bridge/heartbeat',
    '/api/bridge/load',
    '/api/bridge/peers',
    '/api/bridge/problems',
    '/api/bridge/receipts',
    '/api/bridge/requests',
    '/api/bridge/requests/{id}',
    '/api/bridge/requests/{id}/cancel',
    '/api/chat',
    '/api/company/manifest',
    '/api/health',
    '/api/nodes/register',
    '/api/nodes/{node_id}/heartbeat',
    '/api/privacy/audit',
    '/api/privacy/egress',
    '/api/privacy/status',
    '/api/public/status',
    '/api/telemetry/errors',
    '/api/telemetry/metrics',
    '/api/telemetry/overview',
    '/api/telemetry/series',
    '/api/telemetry/slo',
    '/api/telemetry/traces/{traceId}',
    '/api/visitor/id',
    '/bee/v1/{username}',
    '/bee/v2/{username}',
    '/bee/{username}',
    '/v1/chat/completions',
    '/v1/responses',
})
