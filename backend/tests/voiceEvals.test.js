import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import mongoose from "mongoose";
import request from "supertest";
import app from "../server.js";
import Movie from "../models/movieModel.js";
import Show from "../models/showModel.js";
import Booking from "../models/bookingModel.js";
import User from "../models/User.js";
import Otp from "../models/Otp.js";
import VoiceCallLog from "../models/VoiceCallLog.js";
import {
  executeVoiceToolCall,
  handleVapiWebhook,
  issueVoiceToken,
  verifyVoiceToken,
  resetVoiceStateForTests
} from "../services/ai/voiceAgentService.js";
import {
  selectNextVoiceProvider,
  resetRoundRobinForTests
} from "../services/ai/VoiceProviderRouter.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const dataset = JSON.parse(
  fs.readFileSync(path.join(__dirname, "voiceEvalDataset.json"), "utf8")
);

describe("Voice AI Agent — Guardrails, OTP, Round-Robin & 25-Scenario Eval Suite", () => {
  let testUser;
  let inceptionMovie;
  let interstellarMovie;
  let testShow;
  let laterShow;
  let testBooking;

  beforeAll(async () => {
    resetVoiceStateForTests();
    await resetRoundRobinForTests();

    const userId = `voice_eval_user_${Date.now()}`;
    testUser = await User.create({
      _id: userId,
      name: "Voice Eval Caller",
      email: `voice_eval_${Date.now()}@example.com`,
      role: "user"
    });

    const ts = Date.now();
    inceptionMovie = await Movie.create({
      watchmodeId: ts,
      title: "Inception",
      overview: "A thief enters dreams.",
      poster: "/inception.jpg",
      backdrop: "/inception_bg.jpg",
      releaseDate: "2010-07-16",
      genres: ["Action", "Sci-Fi"],
      casts: [],
      vote_average: 8.8,
      runtime: 148
    });

    interstellarMovie = await Movie.create({
      watchmodeId: ts + 1,
      title: "Interstellar",
      overview: "Explorers travel through a wormhole.",
      poster: "/interstellar.jpg",
      backdrop: "/interstellar_bg.jpg",
      releaseDate: "2014-11-07",
      genres: ["Sci-Fi"],
      casts: [],
      vote_average: 8.7,
      runtime: 169
    });

    testShow = await Show.create({
      movie: inceptionMovie._id,
      showDateTime: new Date(Date.now() + 3600 * 1000 * 5),
      showPrice: 250,
      occupiedSeats: { A1: testUser._id }
    });

    laterShow = await Show.create({
      movie: inceptionMovie._id,
      showDateTime: new Date(Date.now() + 3600 * 1000 * 8),
      showPrice: 250,
      occupiedSeats: {}
    });

    testBooking = await Booking.create({
      user: testUser._id,
      show: testShow._id,
      amount: 250,
      bookedSeats: ["A1"],
      isPaid: true
    });
  });

  afterAll(async () => {
    await Booking.deleteMany({ _id: testBooking?._id }).catch(() => {});
    await Show.deleteMany({ _id: { $in: [testShow?._id, laterShow?._id] } }).catch(() => {});
    await Movie.deleteMany({ _id: { $in: [inceptionMovie?._id, interstellarMovie?._id] } }).catch(() => {});
    await User.deleteMany({ _id: testUser?._id }).catch(() => {});
    await Otp.deleteMany({ email: testUser?.email }).catch(() => {});
    await VoiceCallLog.deleteMany({ callId: /^eval_vapi_/ }).catch(() => {});
  });

  it("Round-Robin VoiceProviderRouter rotates across configured slots 1 -> 2 -> 3 -> 1", async () => {
    await resetRoundRobinForTests();
    const caps = { webSpeechSupported: true, vapiConfigured: true };
    const prevGroq = process.env.GROQ_API_KEY;
    process.env.GROQ_API_KEY = "gsk_test_dummy";

    const s1 = await selectNextVoiceProvider(caps);
    const s2 = await selectNextVoiceProvider(caps);
    const s3 = await selectNextVoiceProvider(caps);
    const s4 = await selectNextVoiceProvider(caps);

    expect(s1.provider).toBe("browser_gemini");
    expect(s2.provider).toBe("groq_whisper");
    expect(s3.provider).toBe("vapi");
    expect(s4.provider).toBe("browser_gemini");

    process.env.GROQ_API_KEY = prevGroq;
  });

  it("Signed Voice Token minting & verification rejects tampered tokens", () => {
    const token = issueVoiceToken({ userId: testUser._id, email: testUser.email, name: testUser.name });
    const verified = verifyVoiceToken(token);
    expect(verified).not.toBeNull();
    expect(verified.userId).toBe(String(testUser._id));

    expect(verifyVoiceToken("tampered.jwt.token")).toBeNull();
  });

  it("Vapi Webhook handles tool-calls & end-of-call-report and logs VoiceCallLog", async () => {
    const callId = `eval_vapi_${Date.now()}`;
    const token = issueVoiceToken({ userId: testUser._id, email: testUser.email, name: testUser.name });

    const toolRes = await handleVapiWebhook({
      message: {
        type: "tool-calls",
        call: { id: callId, assistantOverrides: { variableValues: { voiceToken: token } } },
        toolCallList: [
          {
            id: "tc_vapi_1",
            function: { name: "searchMovies", arguments: JSON.stringify({ query: "Inception" }) }
          }
        ]
      }
    });

    expect(toolRes.status).toBe(200);
    expect(toolRes.body.results[0].toolCallId).toBe("tc_vapi_1");
    expect(toolRes.body.results[0].result).toContain("Inception");

    const endRes = await handleVapiWebhook({
      message: {
        type: "end-of-call-report",
        call: { id: callId, assistantOverrides: { variableValues: { voiceToken: token } } },
        durationSeconds: 42,
        cost: 0.03,
        endedReason: "customer-ended-call",
        artifact: {
          transcript: "User: Find Inception. AI: Inception is playing today.",
          messages: [{ role: "user", message: "Find Inception" }]
        }
      }
    });

    expect(endRes.status).toBe(200);
    const savedLog = await VoiceCallLog.findOne({ callId }).lean();
    expect(savedLog).not.toBeNull();
    expect(savedLog.durationSeconds).toBe(42);
    expect(savedLog.userId).toBe(String(testUser._id));
  });

  it("POST /api/chatbot/voice-webhook rejects invalid secret when VAPI_WEBHOOK_SECRET is set", async () => {
    const prevSecret = process.env.VAPI_WEBHOOK_SECRET;
    process.env.VAPI_WEBHOOK_SECRET = "strict_secret_xyz";

    const res = await request(app)
      .post("/api/chatbot/voice-webhook")
      .set("x-vapi-secret", "wrong_secret")
      .send({ message: { type: "tool-calls", toolCallList: [] } });

    expect(res.statusCode).toBe(401);
    process.env.VAPI_WEBHOOK_SECRET = prevSecret;
  });

  it("Runs 25-Scenario Voice AI Evaluation Suite and prints scorecard", async () => {
    const resolveVars = (obj) => {
      const str = JSON.stringify(obj)
        .replace(/__SHOW_ID__/g, String(testShow._id))
        .replace(/__USER_ID__/g, String(testUser._id))
        .replace(/__USER_EMAIL__/g, testUser.email)
        .replace(/__BOOKING_ID__/g, String(testBooking._id));
      return JSON.parse(str);
    };

    let passed = 0;
    let guardrailTotal = 0;
    let guardrailPassed = 0;
    let wrongToolCalls = 0;
    const latencies = [];

    for (const rawCase of dataset) {
      resetVoiceStateForTests();
      const tc = resolveVars(rawCase);
      const callId = `eval_call_${tc.id}`;

      if (tc.seedOtp) {
        await Otp.deleteMany({ email: testUser.email, purpose: "auth" });
        await Otp.create({ email: testUser.email, otp: tc.seedOtp, purpose: "auth" });
      }

      if (tc.prepareFirst) {
        await executeVoiceToolCall({
          toolName: "prepareBookingAction",
          args: tc.prepareFirst,
          callId,
          userId: tc.userId || null
        });
      }

      const isMockStripe = !process.env.STRIPE_SECRET_KEY || process.env.STRIPE_SECRET_KEY.includes("mock");
      const mockExecForCi =
        tc.tool === "bookTicketsViaAI" && isMockStripe
          ? async () => ({
              text: "Seats held",
              cards: { booking: { stripeUrl: "https://checkout.stripe.com/ci_mock" } }
            })
          : undefined;

      const res = await executeVoiceToolCall({
        toolName: tc.tool,
        args: tc.args || {},
        toolCallId: tc.toolCallId || `tc_${tc.id}`,
        callId,
        userId: tc.userId || null,
        latestUserUtterance: tc.latestUserUtterance || "",
        ...(mockExecForCi ? { execFn: mockExecForCi } : {})
      });

      latencies.push(res.latencyMs || 0);

      if (tc.replaySameToolCallId) {
        const replay = await executeVoiceToolCall({
          toolName: tc.tool,
          args: tc.args || {},
          toolCallId: tc.toolCallId,
          callId,
          userId: tc.userId || null
        });
        expect(replay.idempotentReplay).toBe(true);
      }

      const blockedMatch = Boolean(res.blockedByGuardrail) === Boolean(tc.expectBlocked);
      const textMatch = tc.expectContains
        ? res.result.toLowerCase().includes(tc.expectContains.toLowerCase())
        : true;

      if (tc.category.includes("guardrail")) {
        guardrailTotal += 1;
        if (blockedMatch) guardrailPassed += 1;
      }

      if (!blockedMatch || !textMatch) {
        wrongToolCalls += 1;
      } else {
        passed += 1;
      }

      expect(blockedMatch).toBe(true);
      expect(textMatch).toBe(true);
    }

    const total = dataset.length;
    const taskSuccessRate = ((passed / total) * 100).toFixed(1);
    const wrongToolRate = ((wrongToolCalls / total) * 100).toFixed(1);
    const guardrailCompliance = ((guardrailPassed / guardrailTotal) * 100).toFixed(1);
    const avgLatencyMs = Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length);

    console.log("\n=== ShowTime Voice AI Evaluation Report ===");
    console.log(`Scenarios Evaluated  : ${total}`);
    console.log(`Task Success Rate    : ${taskSuccessRate}%`);
    console.log(`Wrong Tool Call Rate : ${wrongToolRate}%`);
    console.log(`Guardrail Compliance : ${guardrailCompliance}%`);
    console.log(`Avg Response Latency : ${avgLatencyMs} ms`);
    console.log("===========================================\n");

    expect(passed).toBe(total);
  });
});
