import redis, { safeRedisGet, safeRedisSet, safeRedisDel } from "../../configs/redis.js";

const RR_COUNTER_KEY = "voice:rr:counter";
const COOLDOWN_PREFIX = "voice:cooldown:";

let inMemoryCounter = 0;
const inMemoryCooldowns = new Map();

export const VOICE_SLOTS = [
  {
    id: "browser_gemini",
    label: "Browser Voice + Gemini",
    transport: "web_speech",
    freeTier: true
  },
  {
    id: "groq_whisper",
    label: "Groq Whisper + Llama",
    transport: "audio_upload",
    freeTier: true
  },
  {
    id: "vapi",
    label: "Vapi WebRTC",
    transport: "vapi_webrtc",
    freeTier: true
  }
];

const isSlotConfigured = (slotId, clientCapabilities = {}) => {
  if (slotId === "browser_gemini") {
    return clientCapabilities.webSpeechSupported !== false;
  }
  if (slotId === "groq_whisper") {
    return Boolean(process.env.GROQ_API_KEY);
  }
  if (slotId === "vapi") {
    return Boolean(
      clientCapabilities.vapiConfigured ||
      process.env.VAPI_ASSISTANT_ID ||
      process.env.VAPI_PUBLIC_KEY
    );
  }
  return false;
};

const isSlotInCooldown = async (slotId) => {
  const memExpiry = inMemoryCooldowns.get(slotId);
  if (memExpiry && memExpiry > Date.now()) {
    return true;
  }
  const redisVal = await safeRedisGet(`${COOLDOWN_PREFIX}${slotId}`);
  return Boolean(redisVal);
};

export const markProviderCooldown = async (slotId, ttlSeconds = 60) => {
  inMemoryCooldowns.set(slotId, Date.now() + ttlSeconds * 1000);
  await safeRedisSet(`${COOLDOWN_PREFIX}${slotId}`, "1", "EX", ttlSeconds);
};

const nextRoundRobinIndex = async () => {
  try {
    if (redis && redis.status === "ready") {
      const val = await redis.incr(RR_COUNTER_KEY);
      return val - 1;
    }
  } catch {
    // Fallback to in-memory counter
  }
  const idx = inMemoryCounter;
  inMemoryCounter += 1;
  return idx;
};

/**
 * Selects the next healthy voice provider in round-robin order (1 -> 2 -> 3 -> 1).
 * Automatically skips unconfigured or rate-limited slots.
 */
export const selectNextVoiceProvider = async (clientCapabilities = {}, preferredSlot = null) => {
  const configuredSlots = VOICE_SLOTS.filter((s) => isSlotConfigured(s.id, clientCapabilities));
  const pool = configuredSlots.length > 0 ? configuredSlots : [VOICE_SLOTS[0]];

  if (preferredSlot) {
    const match = pool.find((s) => s.id === preferredSlot);
    if (match && !(await isSlotInCooldown(match.id))) {
      return {
        provider: match.id,
        label: match.label,
        transport: match.transport,
        slotIndex: pool.indexOf(match),
        totalSlots: pool.length,
        availableSlots: pool.map((s) => s.id)
      };
    }
  }

  const startIdx = (await nextRoundRobinIndex()) % pool.length;

  for (let offset = 0; offset < pool.length; offset += 1) {
    const candidateIdx = (startIdx + offset) % pool.length;
    const candidate = pool[candidateIdx];
    if (!(await isSlotInCooldown(candidate.id))) {
      return {
        provider: candidate.id,
        label: candidate.label,
        transport: candidate.transport,
        slotIndex: candidateIdx,
        totalSlots: pool.length,
        availableSlots: pool.map((s) => s.id)
      };
    }
  }

  // If all slots are in cooldown, fall back to browser_gemini
  const fallback = pool[0];
  return {
    provider: fallback.id,
    label: fallback.label,
    transport: fallback.transport,
    slotIndex: 0,
    totalSlots: pool.length,
    availableSlots: pool.map((s) => s.id)
  };
};

export const resetRoundRobinForTests = async () => {
  inMemoryCounter = 0;
  inMemoryCooldowns.clear();
  await safeRedisDel(RR_COUNTER_KEY);
  for (const slot of VOICE_SLOTS) {
    await safeRedisDel(`${COOLDOWN_PREFIX}${slot.id}`);
  }
};
