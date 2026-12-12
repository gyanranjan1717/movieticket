import jwt from "jsonwebtoken";
import crypto from "crypto";
import OpenAI from "openai";
import { safeRedisGet, safeRedisSet, safeRedisDel } from "../../configs/redis.js";
import { executeToolCall, TOOL_DEFINITIONS } from "./chatbotTools.js";
import { releaseSeatLocks } from "../../controllers/bookingController.js";
import { sendSignupOtpEmail } from "../emailService.js";
import LLMProviderFactory from "./LLMProviderFactory.js";
import VoiceCallLog from "../../models/VoiceCallLog.js";
import Movie from "../../models/movieModel.js";
import Show from "../../models/showModel.js";
import Booking from "../../models/bookingModel.js";
import User from "../../models/User.js";
import Otp from "../../models/Otp.js";
import { markProviderCooldown } from "./VoiceProviderRouter.js";

const JWT_SECRET = process.env.JWT_SECRET || "movieticket_super_secret_jwt_key_2026";
const PENDING_PREFIX = "voice:pending:";
const IDEMP_PREFIX = "voice:idemp:";
const VERIFIED_PREFIX = "voice:verified:";
const OTP_ATTEMPTS_PREFIX = "voice:otp:attempts:";
const OTP_RESEND_PREFIX = "voice:otp:resend:";

// In-memory fallbacks when Redis is unavailable (e.g. unit tests)
const memPending = new Map();
const memIdemp = new Map();
const memVerified = new Map();
const memOtpAttempts = new Map();
const memOtpResend = new Map();

export const VOICE_ALLOWED_TOOLS = new Set([
  "searchMovies",
  "getUpcomingMovies",
  "getAvailableShows",
  "getTheaters",
  "getAvailableSeats",
  "getUserBookings",
  "setMovieReminder",
  "cancelUserBooking",
  "confirmCancelUserBookingWithOtp",
  "bookTicketsViaAI",
  "explainPlatformFeature",
  // Voice-specific guardrail & caller verification tools
  "prepareBookingAction",
  "prepareCancellationAction",
  "releasePendingSelection",
  "requestCallerVerificationOtp",
  "verifyCallerOtp"
]);

export const VOICE_SYSTEM_PROMPT = `You are ShowTime Voice Concierge — a concise, natural-sounding AI voice agent for the ShowTime movie ticketing platform.

STRICT VOICE RULES:
1. Keep every response to 1-2 short, natural spoken sentences (under 35 words). Never read markdown, asterisks, bullet lists, or raw URLs aloud.
2. CONFIRMATION GUARDRAIL (MANDATORY):
   - Before booking/holding seats, you MUST call "prepareBookingAction" first, then read back the exact movie title, showtime, and seat numbers, and ask: "Should I go ahead and hold those seats?" Only call "bookTicketsViaAI" AFTER the caller explicitly says "yes", "confirm", or "go ahead".
   - Before cancelling a ticket, you MUST call "prepareCancellationAction" first, read back the movie title, showtime, and seats, and get an explicit "yes" before calling "confirmCancelUserBookingWithOtp".
3. PAYMENT STATE: "bookTicketsViaAI" only HOLDS seats for 10 minutes and sends a Stripe checkout link to the caller's screen. Always say "Your seats are held for 10 minutes" — NEVER say "Your tickets are booked" before Stripe confirms payment.
4. CALLER VERIFICATION: If the caller is not verified yet and asks for their bookings or wants to cancel, ask for their email, call "requestCallerVerificationOtp", and verify their 6-digit code with "verifyCallerOtp" before revealing booking details.
5. MESSY SPEECH & SOLD OUT: If a movie title is slightly misheard, search cleanly and confirm the closest match. If requested seats are taken, immediately offer the suggested alternative seats or next showtime. If the caller changes their mind, call "releasePendingSelection".`;

// --- Cache Helpers (Redis + In-Memory Fallback) ---

const cacheSet = async (prefix, memMap, key, val, ttlSec = 600) => {
  const serialized = JSON.stringify(val);
  memMap.set(key, { val, exp: Date.now() + ttlSec * 1000 });
  await safeRedisSet(`${prefix}${key}`, serialized, "EX", ttlSec);
};

const cacheGet = async (prefix, memMap, key) => {
  const redisRaw = await safeRedisGet(`${prefix}${key}`);
  if (redisRaw) {
    try {
      return JSON.parse(redisRaw);
    } catch {
      return null;
    }
  }
  const entry = memMap.get(key);
  if (!entry) return null;
  if (entry.exp < Date.now()) {
    memMap.delete(key);
    return null;
  }
  return entry.val;
};

const cacheDel = async (prefix, memMap, key) => {
  memMap.delete(key);
  await safeRedisDel(`${prefix}${key}`);
};

export const resetVoiceStateForTests = () => {
  memPending.clear();
  memIdemp.clear();
  memVerified.clear();
  memOtpAttempts.clear();
  memOtpResend.clear();
};

// --- Short-Lived Signed Caller Token ---

export const issueVoiceToken = (user) => {
  if (!user || !user.userId) {
    throw new Error("Authenticated user required to mint voice token.");
  }
  return jwt.sign(
    {
      userId: String(user.userId),
      email: user.email || null,
      name: user.name || "Movie Lover",
      scope: "voice"
    },
    JWT_SECRET,
    { expiresIn: "15m" }
  );
};

export const verifyVoiceToken = (token) => {
  if (!token || typeof token !== "string") return null;
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (decoded.scope !== "voice" || !decoded.userId) return null;
    return {
      userId: String(decoded.userId),
      email: decoded.email || null,
      name: decoded.name || "Movie Lover"
    };
  } catch {
    return null;
  }
};

// --- Speech Normalization & Fuzzy Matching ---

const WORD_DIGITS = {
  zero: "0", oh: "0", o: "0",
  one: "1", two: "2", three: "3", four: "4", five: "5",
  six: "6", seven: "7", eight: "8", nine: "9"
};

export const normalizeSpokenOtp = (raw) => {
  if (!raw) return "";
  const tokens = String(raw).toLowerCase().trim().split(/[\s,-]+/);
  let out = "";
  for (const t of tokens) {
    if (WORD_DIGITS[t] !== undefined) {
      out += WORD_DIGITS[t];
    } else {
      out += t.replace(/\D/g, "");
    }
  }
  return out;
};

export const levenshteinDistance = (a = "", b = "") => {
  const s = a.toLowerCase();
  const t = b.toLowerCase();
  const m = s.length;
  const n = t.length;
  if (m === 0) return n;
  if (n === 0) return m;

  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i += 1) dp[i][0] = i;
  for (let j = 0; j <= n; j += 1) dp[0][j] = j;

  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
};

export const findBestFuzzyMovieMatch = async (query) => {
  if (!query || typeof query !== "string") return null;
  const movies = await Movie.find({}, { _id: 1, title: 1, genres: 1 }).lean();
  if (!movies || movies.length === 0) return null;

  const q = query.trim().toLowerCase();
  let best = null;
  let bestScore = Infinity;

  for (const movie of movies) {
    const title = (movie.title || "").toLowerCase();
    if (!title) continue;
    if (title.includes(q) || q.includes(title)) {
      return movie;
    }
    const dist = levenshteinDistance(q, title);
    const maxLen = Math.max(q.length, title.length);
    const ratio = dist / maxLen;
    if (ratio < 0.45 && dist < bestScore) {
      bestScore = dist;
      best = movie;
    }
  }
  return best;
};

// --- Affirmative Confirmation Verification ---

const AFFIRMATIVE_RE = /\b(yes|yeah|yep|yup|sure|confirm|confirmed|go ahead|book it|cancel it|do it|proceed|okay|ok|please do|correct)\b/i;
const NEGATIVE_RE = /\b(no|nope|nah|wait|stop|don't|do not|change|cancel that|never mind|hold on)\b/i;

export const isExplicitAffirmative = (utterance = "") => {
  const text = String(utterance || "").trim();
  if (!text) return false;
  if (NEGATIVE_RE.test(text)) return false;
  return AFFIRMATIVE_RE.test(text);
};

export const extractLatestCallerUtterance = (messages = []) => {
  if (!Array.isArray(messages) || messages.length === 0) return "";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m && (m.role === "user" || m.role === "caller")) {
      return m.message || m.content || m.text || "";
    }
  }
  return "";
};

// --- Spoken-Friendly Output Formatter ---

export const formatForVoice = (rawText = "") => {
  if (!rawText) return "";
  return String(rawText)
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1") // markdown links -> label
    .replace(/https?:\/\/\S+/g, "") // strip raw URLs so TTS doesn't spell them
    .replace(/[*_`#>]/g, "") // strip markdown formatting
    .replace(/\s+/g, " ")
    .trim();
};

// --- Voice-Specific Guardrail & Verification Tools ---

const handlePrepareBookingAction = async (args, context) => {
  const { callId } = context;
  const { showId, seats } = args || {};
  if (!showId || !Array.isArray(seats) || seats.length === 0) {
    return {
      text: "Please specify both the show and the seat numbers you want to hold.",
      cards: {}
    };
  }

  const show = await Show.findById(showId).populate("movie").lean();
  if (!show) {
    return {
      text: "I couldn't find that showtime. Would you like me to check available shows?",
      cards: {}
    };
  }

  const normalizedSeats = seats.map((s) => String(s).trim().toUpperCase());
  const occupied = show.occupiedSeats || {};
  const taken = normalizedSeats.filter((s) => Boolean(occupied[s]));

  if (taken.length > 0) {
    const allRows = ["A", "B", "C", "D", "E", "F"];
    const availableSuggestions = [];
    for (const row of allRows) {
      for (let num = 1; num <= 10; num += 1) {
        const seatId = `${row}${num}`;
        if (!occupied[seatId]) availableSuggestions.push(seatId);
        if (availableSuggestions.length >= normalizedSeats.length + 2) break;
      }
      if (availableSuggestions.length >= normalizedSeats.length + 2) break;
    }

    const nextShow = await Show.findOne({
      movie: show.movie?._id || show.movie,
      showDateTime: { $gt: show.showDateTime }
    }).sort({ showDateTime: 1 }).lean();

    const nextTimeHint = nextShow
      ? ` Or there is a later show at ${new Date(nextShow.showDateTime).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}.`
      : "";

    return {
      text: `Seats ${taken.join(", ")} are already taken. Available seats include ${availableSuggestions.slice(0, 4).join(", ")}.${nextTimeHint} Which would you like?`,
      cards: { suggestedSeats: availableSuggestions.slice(0, 4), nextShowId: nextShow?._id }
    };
  }

  const movieTitle = show.movie?.title || "the selected movie";
  const showTimeFormatted = new Date(show.showDateTime).toLocaleString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit"
  });

  await cacheSet(PENDING_PREFIX, memPending, callId, {
    action: "book",
    showId: String(show._id),
    movieTitle,
    showTime: showTimeFormatted,
    seats: normalizedSeats,
    createdAt: Date.now()
  }, 300);

  return {
    text: `Just to confirm: you want to hold seats ${normalizedSeats.join(", ")} for ${movieTitle} at ${showTimeFormatted}. Should I go ahead and hold those seats?`,
    cards: { awaitingConfirmation: true, action: "book", showId: String(show._id), seats: normalizedSeats }
  };
};

const handlePrepareCancellationAction = async (args, context) => {
  const { callId, userId } = context;
  const { bookingId } = args || {};
  if (!userId) {
    return {
      text: "I need to verify your account first. What email address is your booking under?",
      cards: { requiresVerification: true }
    };
  }
  if (!bookingId) {
    return {
      text: "Which booking would you like to cancel?",
      cards: {}
    };
  }

  const booking = await Booking.findById(bookingId).populate({
    path: "show",
    populate: { path: "movie" }
  }).lean();

  if (!booking || String(booking.user) !== String(userId)) {
    return {
      text: "I couldn't find a matching booking on your account.",
      cards: {}
    };
  }

  const movieTitle = booking.show?.movie?.title || "your movie";
  const showTime = booking.show?.showDateTime
    ? new Date(booking.show.showDateTime).toLocaleString("en-US", {
        weekday: "short",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit"
      })
    : "the scheduled time";
  const seats = booking.bookedSeats || [];

  await cacheSet(PENDING_PREFIX, memPending, callId, {
    action: "cancel",
    bookingId: String(booking._id),
    movieTitle,
    showTime,
    seats,
    createdAt: Date.now()
  }, 300);

  return {
    text: `Just to confirm: you want to cancel your ${movieTitle} booking at ${showTime} for seats ${seats.join(", ")}. Should I send the verification code and proceed?`,
    cards: { awaitingConfirmation: true, action: "cancel", bookingId: String(booking._id) }
  };
};

const handleReleasePendingSelection = async (args, context) => {
  const { callId, userId } = context;
  const pending = await cacheGet(PENDING_PREFIX, memPending, callId);
  if (pending && pending.action === "book" && pending.showId && pending.seats && userId) {
    await releaseSeatLocks(pending.showId, pending.seats, userId).catch(() => {});
  }
  await cacheDel(PENDING_PREFIX, memPending, callId);
  return {
    text: "No problem, I've cleared that selection. What movie or seats would you like instead?",
    cards: { selectionCleared: true }
  };
};

const handleRequestCallerVerificationOtp = async (args, context) => {
  const { callId } = context;
  const email = (args?.email || "").trim().toLowerCase();
  if (!email) {
    return { text: "Please tell me the email address on your ShowTime account.", cards: {} };
  }

  const resendState = await cacheGet(OTP_RESEND_PREFIX, memOtpResend, `${callId}:${email}`);
  if (resendState && Date.now() - resendState.lastSentAt < 30000) {
    return {
      text: "I already sent a verification code moments ago. Please check your inbox and read me the 6 digits.",
      cards: {}
    };
  }
  if (resendState && resendState.count >= 3) {
    return {
      text: "You've reached the maximum verification code requests for this call. Please try again later.",
      cards: { rateLimited: true }
    };
  }

  // Always return a neutral message to prevent account enumeration
  const user = await User.findOne({ email }).lean();
  if (user) {
    const otpCode = String(crypto.randomInt(100000, 999999));
    await Otp.deleteMany({ email, purpose: "auth" });
    await Otp.create({ email, otp: otpCode, purpose: "auth", metadata: { callId } });
    await sendSignupOtpEmail(email, user.name || "Movie Lover", otpCode).catch(() => {});
  }

  await cacheSet(OTP_RESEND_PREFIX, memOtpResend, `${callId}:${email}`, {
    lastSentAt: Date.now(),
    count: (resendState?.count || 0) + 1
  }, 600);

  return {
    text: "If an account matches that email, I've sent a 6-digit verification code. Please read me the code when you receive it.",
    cards: { otpRequested: true }
  };
};

const handleVerifyCallerOtp = async (args, context) => {
  const { callId } = context;
  const email = (args?.email || "").trim().toLowerCase();
  const code = normalizeSpokenOtp(args?.otp);

  if (!email || code.length !== 6) {
    return {
      text: "Please provide both your email address and the 6-digit verification code.",
      cards: {}
    };
  }

  const attemptKey = `${callId}:${email}`;
  const attemptState = (await cacheGet(OTP_ATTEMPTS_PREFIX, memOtpAttempts, attemptKey)) || { count: 0 };
  if (attemptState.count >= 5) {
    return {
      text: "Too many incorrect attempts. For security, please request a new code later.",
      cards: { otpLocked: true }
    };
  }

  const otpRecord = await Otp.findOne({ email, purpose: "auth", otp: code }).lean();
  if (!otpRecord) {
    await cacheSet(OTP_ATTEMPTS_PREFIX, memOtpAttempts, attemptKey, { count: attemptState.count + 1 }, 300);
    return {
      text: "That code didn't match. Please double-check the 6 digits and try again.",
      cards: { verified: false }
    };
  }

  const user = await User.findOne({ email }).lean();
  if (!user) {
    return { text: "Verification failed. Please check your email and try again.", cards: { verified: false } };
  }

  await Otp.deleteOne({ _id: otpRecord._id });
  await cacheDel(OTP_ATTEMPTS_PREFIX, memOtpAttempts, attemptKey);
  await cacheSet(VERIFIED_PREFIX, memVerified, callId, { userId: String(user._id), email }, 900);

  return {
    text: `Thanks ${user.name || "there"}, you're verified! How can I help with your bookings?`,
    cards: { verified: true, userId: String(user._id) }
  };
};

// --- Core Voice Tool Execution (Guardrails + Idempotency + Admin Block) ---

const normalizeToolResultForVoice = (toolName, toolResult) => {
  if (!toolResult || typeof toolResult !== "object") {
    return { text: "Done.", cards: {} };
  }

  const cards = { ...(toolResult.cards || {}) };
  if (toolName === "searchMovies" || toolName === "getUpcomingMovies") {
    if (!cards.movies && Array.isArray(toolResult.movies)) {
      cards.movies = toolResult.movies;
    }
  } else if (toolName === "getAvailableShows") {
    if (!cards.shows && Array.isArray(toolResult.shows)) {
      cards.shows = toolResult.shows;
    }
  }

  if (toolResult.text) {
    return { ...toolResult, cards };
  }

  let text = toolResult.message;
  if (!text) {
    if (toolName === "searchMovies") {
      const titles = (toolResult.movies || []).map((m) => m.title).filter(Boolean);
      text = titles.length > 0
        ? `Found ${titles.length} movies: ${titles.join(", ")}.`
        : "No matching movies found.";
    } else if (toolName === "getAvailableShows") {
      const shows = toolResult.shows || [];
      const title = toolResult.movieTitle || shows[0]?.movieTitle || "that movie";
      text = shows.length > 0
        ? `Found ${shows.length} showtimes for ${title}.`
        : `No active showtimes found for ${title}.`;
    } else if (toolName === "getAvailableSeats") {
      text = toolResult.found
        ? `${toolResult.movieTitle || "This show"} has ${toolResult.totalAvailable} available seats, including ${(toolResult.recommendedSeats || []).join(", ")}.`
        : "Could not find seat availability for that show.";
    } else if (toolName === "getTheaters") {
      const names = (toolResult.theaters || []).map((t) => t.name).filter(Boolean).slice(0, 3);
      text = names.length > 0
        ? `Found ${toolResult.theaters.length} theaters in ${toolResult.city}: ${names.join(", ")}.`
        : "No theaters found.";
    } else if (toolName === "getUserBookings") {
      const bookings = toolResult.bookings || [];
      text = bookings.length > 0
        ? `You have ${bookings.length} bookings, including ${bookings[0].movieTitle}.`
        : "You have no active bookings.";
    } else {
      text = "Done.";
    }
  }

  return { ...toolResult, text, cards };
};

export const executeVoiceToolCall = async ({
  toolName,
  args = {},
  toolCallId = null,
  callId = "default_voice_call",
  userId = null,
  latestUserUtterance = "",
  messages = [],
  execFn = executeToolCall
}) => {
  const startedAt = Date.now();

  // 1. Block all admin or unknown tools
  if (!VOICE_ALLOWED_TOOLS.has(toolName)) {
    return {
      result: "That action is not permitted on the voice agent.",
      blockedByGuardrail: true,
      latencyMs: Date.now() - startedAt
    };
  }

  // 2. Idempotency check by toolCallId (prevents duplicate bookings/refunds on retries)
  if (toolCallId) {
    const cached = await cacheGet(IDEMP_PREFIX, memIdemp, toolCallId);
    if (cached) {
      return {
        ...cached,
        idempotentReplay: true,
        latencyMs: Date.now() - startedAt
      };
    }
  }

  // Resolve verified caller identity from token or OTP session
  let resolvedUserId = userId;
  if (!resolvedUserId) {
    const verified = await cacheGet(VERIFIED_PREFIX, memVerified, callId);
    if (verified?.userId) resolvedUserId = verified.userId;
  }

  const utterance = latestUserUtterance || extractLatestCallerUtterance(messages);
  const context = { callId, userId: resolvedUserId, isAdmin: false };

  let toolResult;

  // 3. Voice-specific tools
  if (toolName === "prepareBookingAction") {
    toolResult = await handlePrepareBookingAction(args, context);
  } else if (toolName === "prepareCancellationAction") {
    toolResult = await handlePrepareCancellationAction(args, context);
  } else if (toolName === "releasePendingSelection") {
    toolResult = await handleReleasePendingSelection(args, context);
  } else if (toolName === "requestCallerVerificationOtp") {
    toolResult = await handleRequestCallerVerificationOtp(args, context);
  } else if (toolName === "verifyCallerOtp") {
    toolResult = await handleVerifyCallerOtp(args, context);
  } else {
    // 4. Enforce confirmation guardrail for state-mutating booking/cancellation tools
    if (toolName === "bookTicketsViaAI") {
      if (!resolvedUserId) {
        return {
          result: "Please sign in or verify your email with an OTP before I can hold seats for you.",
          blockedByGuardrail: true,
          latencyMs: Date.now() - startedAt
        };
      }
      const pending = await cacheGet(PENDING_PREFIX, memPending, callId);
      if (!pending || pending.action !== "book") {
        return {
          result: "Guardrail blocked: please call prepareBookingAction first and confirm movie, showtime, and seats with the caller.",
          blockedByGuardrail: true,
          latencyMs: Date.now() - startedAt
        };
      }
      if (!isExplicitAffirmative(utterance)) {
        return {
          result: `Confirmation required: ask the caller to say yes to holding seats ${pending.seats.join(", ")} for ${pending.movieTitle} at ${pending.showTime}.`,
          blockedByGuardrail: true,
          latencyMs: Date.now() - startedAt
        };
      }

      // Execute ONLY the exact stored pending payload
      toolResult = await execFn("bookTicketsViaAI", {
        showId: pending.showId,
        seats: pending.seats
      }, context);

      if (toolResult?.cards?.booking?.stripeUrl || toolResult?.cards?.checkoutUrl) {
        await cacheDel(PENDING_PREFIX, memPending, callId);
        toolResult.text = `Your seats ${pending.seats.join(", ")} for ${pending.movieTitle} are held for 10 minutes. Please complete payment using the Stripe checkout link on your screen.`;
      }
    } else if (toolName === "confirmCancelUserBookingWithOtp") {
      if (!resolvedUserId) {
        return {
          result: "Caller verification required before cancelling a booking.",
          blockedByGuardrail: true,
          latencyMs: Date.now() - startedAt
        };
      }
      const pending = await cacheGet(PENDING_PREFIX, memPending, callId);
      if (!pending || pending.action !== "cancel") {
        return {
          result: "Guardrail blocked: please call prepareCancellationAction and confirm the booking details with the caller first.",
          blockedByGuardrail: true,
          latencyMs: Date.now() - startedAt
        };
      }
      if (!isExplicitAffirmative(utterance) && !normalizeSpokenOtp(args?.otp)) {
        return {
          result: `Confirmation required before cancelling ${pending.movieTitle}.`,
          blockedByGuardrail: true,
          latencyMs: Date.now() - startedAt
        };
      }

      const normalizedOtp = normalizeSpokenOtp(args?.otp);
      toolResult = await execFn("confirmCancelUserBookingWithOtp", {
        bookingId: pending.bookingId,
        otp: normalizedOtp
      }, context);

      if (!toolResult?.text?.toLowerCase().includes("invalid")) {
        await cacheDel(PENDING_PREFIX, memPending, callId);
      }
    } else if (toolName === "getUserBookings" || toolName === "cancelUserBooking") {
      if (!resolvedUserId) {
        return {
          result: "I need to verify your identity first. What email address is on your ShowTime account?",
          blockedByGuardrail: true,
          latencyMs: Date.now() - startedAt
        };
      }
      toolResult = await execFn(toolName, args, context);
    } else if (toolName === "searchMovies" || toolName === "getAvailableShows") {
      toolResult = normalizeToolResultForVoice(toolName, await execFn(toolName, args, context));
      // Fuzzy movie title fallback if no direct matches found (including when searchMovies falls back to generic active shows)
      const queryStr = args?.query || args?.movieTitle;
      const qLower = queryStr ? queryStr.trim().toLowerCase() : "";
      const hasDirectSearchMatch =
        toolName === "searchMovies" &&
        qLower &&
        (toolResult?.cards?.movies || []).some(
          (m) =>
            (m.title && m.title.toLowerCase().includes(qLower)) ||
            (m.overview && m.overview.toLowerCase().includes(qLower))
        );
      const needsFuzzyFallback =
        queryStr &&
        (toolName === "searchMovies"
          ? !hasDirectSearchMatch
          : !toolResult?.cards?.shows?.length);

      if (needsFuzzyFallback) {
        const fuzzy = await findBestFuzzyMovieMatch(queryStr);
        if (fuzzy) {
          toolResult = normalizeToolResultForVoice(
            toolName,
            await execFn(
              toolName,
              toolName === "searchMovies" ? { query: fuzzy.title } : { ...args, movieTitle: fuzzy.title },
              context
            )
          );
          if (toolResult?.text) {
            toolResult.text = `Assuming you meant ${fuzzy.title}: ${toolResult.text}`;
          }
        }
      }
    } else {
      toolResult = await execFn(toolName, args, context);
    }
  }

  toolResult = normalizeToolResultForVoice(toolName, toolResult);
  const spokenText = formatForVoice(toolResult?.text || "Done.");
  const responseObj = {
    result: spokenText,
    cards: toolResult?.cards || {},
    blockedByGuardrail: false,
    latencyMs: Date.now() - startedAt
  };

  if (toolCallId) {
    await cacheSet(IDEMP_PREFIX, memIdemp, toolCallId, responseObj, 600);
  }

  return responseObj;
};

// --- Vapi Webhook Handler ---

export const handleVapiWebhook = async (payload = {}) => {
  const message = payload.message || payload;
  const type = message.type;
  const call = message.call || {};
  const callId = call.id || payload.callId || `vapi_${Date.now()}`;

  // Extract signed caller token from assistant variableValues or metadata
  const rawToken =
    call.assistantOverrides?.variableValues?.voiceToken ||
    call.metadata?.voiceToken ||
    message.variableValues?.voiceToken ||
    null;
  const verifiedCaller = verifyVoiceToken(rawToken);
  const userId = verifiedCaller?.userId || null;

  const transcriptMessages =
    message.artifact?.messages ||
    message.messages ||
    [];

  if (type === "tool-calls") {
    const toolCallList = message.toolCallList || message.toolCalls || [];
    const results = [];

    for (const tc of toolCallList) {
      const fn = tc.function || tc;
      const toolName = fn.name;
      let parsedArgs = fn.arguments || {};
      if (typeof parsedArgs === "string") {
        try {
          parsedArgs = JSON.parse(parsedArgs);
        } catch {
          parsedArgs = {};
        }
      }

      const execRes = await executeVoiceToolCall({
        toolName,
        args: parsedArgs,
        toolCallId: tc.id || tc.toolCallId,
        callId,
        userId,
        messages: transcriptMessages
      });

      results.push({
        toolCallId: tc.id || tc.toolCallId,
        result: execRes.result
      });
    }

    return { status: 200, body: { results } };
  }

  if (type === "end-of-call-report") {
    // Clean up any unconfirmed pending selection when call ends/drops
    await cacheDel(PENDING_PREFIX, memPending, callId);

    const artifact = message.artifact || {};
    const toolTraces = [];
    for (const m of artifact.messages || []) {
      if (m.role === "tool_calls" && Array.isArray(m.toolCalls)) {
        for (const tc of m.toolCalls) {
          toolTraces.push({
            toolCallId: tc.id || null,
            name: tc.function?.name || "unknown",
            args: tc.function?.arguments || {}
          });
        }
      }
    }

    await VoiceCallLog.findOneAndUpdate(
      { callId },
      {
        callId,
        provider: "vapi",
        userId,
        status: "ended",
        endedReason: message.endedReason || "",
        durationSeconds: Math.round(message.durationSeconds || 0),
        costUsd: Number(message.cost || 0),
        transcript: artifact.transcript || message.transcript || "",
        messages: artifact.messages || [],
        toolTraces,
        metadata: {
          recordingUrl: artifact.recordingUrl || null
        }
      },
      { upsert: true, new: true }
    );

    return { status: 200, body: { received: true } };
  }

  return { status: 200, body: { received: true } };
};

// --- Voice Tool Schemas for Groq / Gemini / Vapi ---

export const getVoiceToolSchemas = () => {
  const baseTools = TOOL_DEFINITIONS.filter((t) => VOICE_ALLOWED_TOOLS.has(t.name));
  const extraVoiceTools = [
    {
      name: "prepareBookingAction",
      description: "Validate seat availability and stage a booking confirmation before holding seats. Always call this before bookTicketsViaAI.",
      parameters: {
        type: "object",
        properties: {
          showId: { type: "string", description: "MongoDB Show ID" },
          seats: { type: "array", items: { type: "string" }, description: "Seat codes like ['A1', 'A2']" }
        },
        required: ["showId", "seats"]
      }
    },
    {
      name: "prepareCancellationAction",
      description: "Stage a booking cancellation confirmation before requesting or verifying cancellation OTP.",
      parameters: {
        type: "object",
        properties: {
          bookingId: { type: "string", description: "MongoDB Booking ID" }
        },
        required: ["bookingId"]
      }
    },
    {
      name: "releasePendingSelection",
      description: "Release staged seat selection when the caller changes their mind mid-call.",
      parameters: { type: "object", properties: {} }
    },
    {
      name: "requestCallerVerificationOtp",
      description: "Send a 6-digit verification OTP to the caller's email before accessing bookings.",
      parameters: {
        type: "object",
        properties: {
          email: { type: "string", description: "Caller's account email address" }
        },
        required: ["email"]
      }
    },
    {
      name: "verifyCallerOtp",
      description: "Verify the 6-digit OTP spoken by the caller.",
      parameters: {
        type: "object",
        properties: {
          email: { type: "string" },
          otp: { type: "string", description: "6-digit OTP (digits or spoken words)" }
        },
        required: ["email", "otp"]
      }
    }
  ];

  return [...baseTools, ...extraVoiceTools];
};

// --- Groq Whisper + Groq Llama Turn Handler ---

export const transcribeAudioWithGroq = async (audioBuffer, mimeType = "audio/webm") => {
  if (!process.env.GROQ_API_KEY) {
    throw new Error("GROQ_API_KEY is not configured.");
  }
  const client = new OpenAI({
    apiKey: process.env.GROQ_API_KEY,
    baseURL: "https://api.groq.com/openai/v1"
  });

  const ext = mimeType.includes("wav") ? "wav" : mimeType.includes("mp4") ? "m4a" : "webm";
  const file = new File([audioBuffer], `voice_input.${ext}`, { type: mimeType });

  try {
    const transcription = await client.audio.transcriptions.create({
      file,
      model: process.env.GROQ_STT_MODEL || "whisper-large-v3-turbo",
      language: "en"
    });
    return transcription.text || "";
  } catch (err) {
    if (err.status === 429) {
      await markProviderCooldown("groq_whisper", 60);
    }
    throw err;
  }
};

export const runVoiceConversationTurn = async ({
  provider = "browser_gemini",
  messages = [],
  callId,
  userId = null
}) => {
  const startedAt = Date.now();
  const latestUtterance = extractLatestCallerUtterance(messages);
  const voiceTools = getVoiceToolSchemas();
  const collectedCards = {};
  const toolTraces = [];

  const wrappedExecute = async (name, args) => {
    const res = await executeVoiceToolCall({
      toolName: name,
      args,
      toolCallId: `${callId}_${name}_${Date.now()}`,
      callId,
      userId,
      latestUserUtterance: latestUtterance,
      messages
    });
    Object.assign(collectedCards, res.cards || {});
    toolTraces.push({ name, args, latencyMs: res.latencyMs, blockedByGuardrail: res.blockedByGuardrail });
    return { text: res.result, cards: res.cards };
  };

  if (provider === "groq_whisper" && process.env.GROQ_API_KEY) {
    try {
      const groqClient = new OpenAI({
        apiKey: process.env.GROQ_API_KEY,
        baseURL: "https://api.groq.com/openai/v1"
      });
      const openaiTools = voiceTools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters
        }
      }));

      const convo = [
        { role: "system", content: VOICE_SYSTEM_PROMPT },
        ...messages.slice(-8).map((m) => ({
          role: m.role === "assistant" ? "assistant" : "user",
          content: m.content || m.text || ""
        }))
      ];

      let response = await groqClient.chat.completions.create({
        model: process.env.GROQ_LLM_MODEL || "openai/gpt-oss-120b",
        messages: convo,
        tools: openaiTools,
        tool_choice: "auto",
        temperature: 0.4,
        max_tokens: 220
      });

      let msg = response.choices?.[0]?.message;
      let hops = 0;
      while (msg?.tool_calls?.length && hops < 3) {
        hops += 1;
        convo.push(msg);
        for (const tc of msg.tool_calls) {
          let parsedArgs = {};
          try {
            parsedArgs = JSON.parse(tc.function.arguments || "{}");
          } catch {
            parsedArgs = {};
          }
          const toolOut = await wrappedExecute(tc.function.name, parsedArgs);
          convo.push({
            role: "tool",
            tool_call_id: tc.id,
            content: toolOut.text
          });
        }
        response = await groqClient.chat.completions.create({
          model: process.env.GROQ_LLM_MODEL || "openai/gpt-oss-120b",
          messages: convo,
          tools: openaiTools,
          tool_choice: "auto",
          temperature: 0.4,
          max_tokens: 220
        });
        msg = response.choices?.[0]?.message;
      }

      const replyText = formatForVoice(msg?.content || "How can I help with your movie booking?");
      await VoiceCallLog.findOneAndUpdate(
        { callId },
        {
          callId,
          provider: "groq_whisper",
          userId,
          status: "active",
          $push: { toolTraces: { $each: toolTraces } },
          avgLatencyMs: Date.now() - startedAt
        },
        { upsert: true }
      ).catch(() => {});

      return {
        text: replyText,
        cards: collectedCards,
        provider: "groq_whisper",
        latencyMs: Date.now() - startedAt
      };
    } catch (err) {
      if (err.status === 429) {
        await markProviderCooldown("groq_whisper", 60);
      }
      // Graceful failover to Gemini
    }
  }

  // Default / Failover: Gemini Free Tier via LLMProviderFactory
  const llm = await LLMProviderFactory.getActiveProvider({ provider: "gemini", temperature: 0.4 });
  const aiRes = await llm.generateResponse({
    messages: messages.slice(-8),
    systemPrompt: VOICE_SYSTEM_PROMPT,
    tools: voiceTools,
    executeTool: wrappedExecute,
    context: { callId, userId, isAdmin: false }
  });

  await VoiceCallLog.findOneAndUpdate(
    { callId },
    {
      callId,
      provider: "browser_gemini",
      userId,
      status: "active",
      $push: { toolTraces: { $each: toolTraces } },
      avgLatencyMs: Date.now() - startedAt
    },
    { upsert: true }
  ).catch(() => {});

  return {
    text: formatForVoice(aiRes.text),
    cards: { ...collectedCards, ...(aiRes.cards || {}) },
    provider: "browser_gemini",
    latencyMs: Date.now() - startedAt
  };
};
