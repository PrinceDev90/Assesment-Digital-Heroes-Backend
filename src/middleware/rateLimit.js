const buckets = new Map();

/**
 * Dependency-free in-memory sliding-window rate limiter for API endpoints.
 */
export function createRateLimiter({
  windowMs = 60_000,
  max = 60,
  keyPrefix = "global",
} = {}) {
  return (req, res, next) => {
    const ip = req.ip || req.socket?.remoteAddress || "unknown";
    const key = `${keyPrefix}:${ip}`;
    const now = Date.now();
    const cutoff = now - windowMs;

    const entry = buckets.get(key) || [];
    const recent = entry.filter((ts) => ts > cutoff);

    res.setHeader("X-RateLimit-Limit", String(max));

    if (recent.length >= max) {
      res.setHeader("X-RateLimit-Remaining", "0");
      res.setHeader("Retry-After", String(Math.ceil(windowMs / 1000)));
      return res.status(429).json({
        error: "Too Many Requests",
        code: "RATE_LIMIT_EXCEEDED",
        message: "Rate limit exceeded. Please wait briefly and try again.",
      });
    }

    recent.push(now);
    buckets.set(key, recent);
    res.setHeader("X-RateLimit-Remaining", String(Math.max(0, max - recent.length)));
    return next();
  };
}

/**
 * Security response headers for Express API responses.
 */
export function securityHeaders(req, res, next) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-XSS-Protection", "0");
  return next();
}
