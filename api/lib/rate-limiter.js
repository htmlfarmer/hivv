class RateLimiter {
    // THE quota defaults, in one place. `checkLimit` reads them when a user
    // has no `user_quotas` row, and the Observatory's MEASURE door reads the
    // SAME object — two copies of these numbers would drift, and a panel
    // showing limits the gate does not use is a decoration.
    //
    // Found live while building the quota panel: `requestsPerMonth` was
    // MISSING here, so `limits.requestsPerMonth` was undefined for every
    // user without a quota row, `Math.max(0, undefined - n)` was NaN, and
    // `allowed.requests = … && NaN > 0` was false — every logged-in user
    // without a user_quotas row was permanently quota-blocked on /v1/chat.
    // A limit that cannot be read is not a limit; it is a wall.
    static DEFAULT_LIMITS = {
        requestsPerMinute: 60,
        requestsPerHour: 1000,
        requestsPerDay: 10000,
        requestsPerMonth: 100000,
        tokensPerHour: 100000,
        tokensPerDay: 500000,
        tokensPerMonth: 2000000
    };

    constructor(pool) {
        this.pool = pool;
        this.inMemoryLimits = new Map();
        this.windowMs = 60 * 1000;
        this.defaultLimits = { ...RateLimiter.DEFAULT_LIMITS };
    }

    async getUserQuota(userId, providerId = null) {
        try {
            const result = await this.pool.query(
                'SELECT * FROM user_quotas WHERE user_id = $1 AND (provider_id = $2 OR provider_id IS NULL)',
                [userId, providerId]
            );
            if (result.rows.length > 0) {
                return result.rows[0];
            }
        } catch (err) {
            console.error('Failed to get user quota:', err.message);
        }
        return null;
    }

    async getUserUsage(userId, providerId = null) {
        const now = new Date();
        const hourAgo = new Date(now.getTime() - 60 * 60 * 1000);
        const dayAgo = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const monthAgo = new Date(now.getFullYear(), now.getMonth(), 1);

        try {
            const [hourResult, dayResult, monthResult] = await Promise.all([
                this.pool.query(`
                    SELECT COUNT(*) as count, COALESCE(SUM(total_tokens), 0) as tokens
                    FROM usage_logs
                    WHERE user_id = $1 AND created_at > $2
                    ${providerId ? 'AND provider_id = $3' : ''}
                `, providerId ? [userId, hourAgo, providerId] : [userId, hourAgo]),

                this.pool.query(`
                    SELECT COUNT(*) as count, COALESCE(SUM(total_tokens), 0) as tokens
                    FROM usage_logs
                    WHERE user_id = $1 AND created_at > $2
                    ${providerId ? 'AND provider_id = $3' : ''}
                `, providerId ? [userId, dayAgo, providerId] : [userId, dayAgo]),

                this.pool.query(`
                    SELECT COUNT(*) as count, COALESCE(SUM(total_tokens), 0) as tokens
                    FROM usage_logs
                    WHERE user_id = $1 AND created_at > $2
                    ${providerId ? 'AND provider_id = $3' : ''}
                `, providerId ? [userId, monthAgo, providerId] : [userId, monthAgo])
            ]);

            return {
                requestsThisHour: parseInt(hourResult.rows[0].count),
                requestsToday: parseInt(dayResult.rows[0].count),
                requestsThisMonth: parseInt(monthResult.rows[0].count),
                tokensThisHour: parseInt(hourResult.rows[0].tokens),
                tokensToday: parseInt(dayResult.rows[0].tokens),
                tokensThisMonth: parseInt(monthResult.rows[0].tokens)
            };
        } catch (err) {
            console.error('Failed to get user usage:', err.message);
            return {
                requestsThisHour: 0,
                requestsToday: 0,
                requestsThisMonth: 0,
                tokensThisHour: 0,
                tokensToday: 0,
                tokensThisMonth: 0
            };
        }
    }

    async checkLimit(userId, providerId = null) {
        const quota = await this.getUserQuota(userId, providerId);
        const usage = await this.getUserUsage(userId, providerId);

        // Every limit falls back to DEFAULT_LIMITS — including tokens, which
        // used to be literals buried here where no panel could read them.
        const limits = {
            requestsPerHour: quota?.requests_per_hour || this.defaultLimits.requestsPerHour,
            requestsPerDay: quota?.requests_per_day || this.defaultLimits.requestsPerDay,
            requestsPerMonth: quota?.requests_per_month || this.defaultLimits.requestsPerMonth,
            tokensPerHour: quota?.tokens_per_hour || this.defaultLimits.tokensPerHour,
            tokensPerDay: quota?.tokens_per_day || this.defaultLimits.tokensPerDay,
            tokensPerMonth: quota?.tokens_per_month || this.defaultLimits.tokensPerMonth
        };

        const remaining = {
            requestsPerHour: Math.max(0, limits.requestsPerHour - usage.requestsThisHour),
            requestsPerDay: Math.max(0, limits.requestsPerDay - usage.requestsToday),
            requestsPerMonth: Math.max(0, limits.requestsPerMonth - usage.requestsThisMonth),
            tokensPerHour: Math.max(0, limits.tokensPerHour - usage.tokensThisHour),
            tokensPerDay: Math.max(0, limits.tokensPerDay - usage.tokensToday),
            tokensPerMonth: Math.max(0, limits.tokensPerMonth - usage.tokensThisMonth)
        };

        const allowed = {
            requests: remaining.requestsPerHour > 0 && remaining.requestsPerDay > 0 && remaining.requestsPerMonth > 0,
            tokens: remaining.tokensPerHour > 0 && remaining.tokensPerDay > 0 && remaining.tokensPerMonth > 0
        };

        return {
            allowed: allowed.requests && allowed.tokens,
            limits,
            remaining,
            usage,
            quota
        };
    }

    checkInMemoryLimit(key, maxRequests, windowMs) {
        const now = Date.now();
        const keyData = this.inMemoryLimits.get(key) || { requests: [], tokens: 0 };

        keyData.requests = keyData.requests.filter(t => now - t < windowMs);

        if (keyData.requests.length >= maxRequests) {
            return { allowed: false, remaining: 0, resetAt: keyData.requests[0] + windowMs };
        }

        keyData.requests.push(now);
        this.inMemoryLimits.set(key, keyData);

        return {
            allowed: true,
            remaining: maxRequests - keyData.requests.length,
            resetAt: now + windowMs
        };
    }

    getInMemoryStatus(key, maxRequests, windowMs) {
        const now = Date.now();
        const keyData = this.inMemoryLimits.get(key) || { requests: [], tokens: 0 };

        const validRequests = keyData.requests.filter(t => now - t < windowMs);

        return {
            current: validRequests.length,
            max: maxRequests,
            remaining: Math.max(0, maxRequests - validRequests.length),
            resetAt: validRequests.length > 0
                ? Math.min(...validRequests) + windowMs
                : now
        };
    }
}

class IPBasedLimiter {
    constructor() {
        this.requests = new Map();
        this.windowMs = 60 * 1000;
        this.maxRequests = 60;
    }

    check(ip) {
        const now = Date.now();
        const key = `ip:${ip}`;
        const data = this.requests.get(key) || [];

        const valid = data.filter(t => now - t < this.windowMs);
        valid.push(now);
        this.requests.set(key, valid);

        if (valid.length > this.maxRequests) {
            return {
                allowed: false,
                remaining: 0,
                resetAt: valid[0] + this.windowMs
            };
        }

        return {
            allowed: true,
            remaining: this.maxRequests - valid.length,
            resetAt: now + this.windowMs
        };
    }

    /**
     * READ-ONLY window status — how much of the window is left WITHOUT
     * spending any of it. check() PUSHES a timestamp (it is the gate), so a
     * door that only wants to DISPLAY the remaining allowance must never
     * call it: GET /api/quota used to call a method this class never had
     * (getInMemoryStatus lives on RateLimiter) and answered 500 to every
     * anonymous caller.
     *
     * 'allowed' predicts the NEXT request: with maxRequests=60 and 60
     * already in the window, check() would deny the 61st.
     */
    status(ip) {
        const now = Date.now();
        const data = this.requests.get(`ip:${ip}`) || [];
        const valid = data.filter(t => now - t < this.windowMs);
        const remaining = Math.max(0, this.maxRequests - valid.length);
        return {
            allowed: remaining > 0,
            remaining,
            resetAt: valid.length ? valid[0] + this.windowMs : now + this.windowMs
        };
    }

    cleanup() {
        const now = Date.now();
        for (const [key, times] of this.requests) {
            const valid = times.filter(t => now - t < this.windowMs * 2);
            if (valid.length === 0) {
                this.requests.delete(key);
            } else {
                this.requests.set(key, valid);
            }
        }
    }
}

module.exports = { RateLimiter, IPBasedLimiter };
