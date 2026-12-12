import redis from "../configs/redis.js";

// In-memory fallback store when Redis is unavailable
const memoryStore = new Map();

const getClientIp = (req) => {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.length > 0) {
    return forwarded.split(",")[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || "unknown";
};

const incrementCounter = async (key, windowMs) => {
  if (redis.status === "ready") {
    try {
      const count = await redis.incr(key);
      if (count === 1) {
        await redis.pexpire(key, windowMs);
      }
      const ttl = await redis.pttl(key);
      return {
        count,
        resetAt: Date.now() + (ttl > 0 ? ttl : windowMs),
      };
    } catch (err) {
      console.warn(`Rate limiter Redis fallback for ${key}:`, err.message);
    }
  }

  const now = Date.now();
  const existing = memoryStore.get(key);
  if (!existing || existing.resetAt <= now) {
    const entry = { count: 1, resetAt: now + windowMs };
    memoryStore.set(key, entry);
    // Prune stale entries occasionally to keep memory bounded
    if (memoryStore.size > 5000) {
      for (const [k, v] of memoryStore.entries()) {
        if (v.resetAt <= now) memoryStore.delete(k);
      }
    }
    return entry;
  }

  existing.count += 1;
  return existing;
};

/**
 * Creates an Express rate-limiting middleware backed by Redis with an in-memory fallback.
 */
export const createRateLimiter = ({
  windowMs = 15 * 60 * 1000,
  max = 20,
  keyPrefix = "rl:general",
  message = "Too many requests. Please try again later.",
  keyGenerator = null,
}) => {
  return async (req, res, next) => {
    if (process.env.NODE_ENV === "test" && process.env.ENABLE_RATE_LIMIT_IN_TEST !== "true") {
      return next();
    }

    const identifier = keyGenerator ? keyGenerator(req) : getClientIp(req);
    const key = `${keyPrefix}:${identifier}`;

    const { count, resetAt } = await incrementCounter(key, windowMs);
    const remaining = Math.max(0, max - count);

    res.setHeader("X-RateLimit-Limit", String(max));
    res.setHeader("X-RateLimit-Remaining", String(remaining));

    if (count > max) {
      const retryAfterSec = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
      res.setHeader("Retry-After", String(retryAfterSec));
      return res.status(429).json({
        success: false,
        message,
        retryAfterSeconds: retryAfterSec,
      });
    }

    next();
  };
};

// Login / Password / Admin-login rate limiter: 10 attempts per 15 min per IP
export const loginRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyPrefix: "rl:auth:login",
  message: "Too many login attempts. Please wait 15 minutes before trying again.",
});

// OTP rate limiter: 5 requests per 15 min per IP+email
export const otpRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 5,
  keyPrefix: "rl:auth:otp",
  message: "Too many OTP requests. Please wait 15 minutes before requesting another code.",
  keyGenerator: (req) => {
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    return `${getClientIp(req)}:${email || "no-email"}`;
  },
});

// Chatbot endpoint rate limiter: 30 requests per 15 min per IP
export const chatbotRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyPrefix: "rl:chatbot",
  message: "You are sending messages too quickly. Please wait a few minutes.",
});

const GUEST_AI_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours
const GUEST_AI_LIMIT = parseInt(process.env.GUEST_AI_LIMIT || "5", 10);

/**
 * Tracks and enforces a daily free-message quota for unauthenticated ShowTime AI guests.
 */
export const checkAndIncrementGuestAiUsage = async (req) => {
  if (process.env.NODE_ENV === "test" && process.env.ENABLE_RATE_LIMIT_IN_TEST !== "true") {
    return { allowed: true, used: 0, limit: GUEST_AI_LIMIT, remaining: GUEST_AI_LIMIT };
  }

  const key = `rl:guest_ai:${getClientIp(req)}`;
  const { count } = await incrementCounter(key, GUEST_AI_WINDOW_MS);

  return {
    allowed: count <= GUEST_AI_LIMIT,
    used: Math.min(count, GUEST_AI_LIMIT),
    limit: GUEST_AI_LIMIT,
    remaining: Math.max(0, GUEST_AI_LIMIT - count),
  };
};
