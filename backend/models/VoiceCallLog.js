import mongoose from "mongoose";

const toolTraceSchema = new mongoose.Schema(
  {
    toolCallId: { type: String, default: null },
    name: { type: String, required: true },
    args: { type: Object, default: {} },
    success: { type: Boolean, default: true },
    latencyMs: { type: Number, default: 0 },
    blockedByGuardrail: { type: Boolean, default: false },
    idempotentReplay: { type: Boolean, default: false }
  },
  { _id: false }
);

const voiceCallLogSchema = new mongoose.Schema(
  {
    callId: { type: String, required: true, unique: true, index: true },
    provider: {
      type: String,
      enum: ["vapi", "groq_whisper", "browser_gemini"],
      default: "vapi",
      index: true
    },
    userId: { type: String, default: null, index: true },
    status: {
      type: String,
      enum: ["active", "ended", "failed", "dropped"],
      default: "ended"
    },
    endedReason: { type: String, default: "" },
    durationSeconds: { type: Number, default: 0 },
    costUsd: { type: Number, default: 0 },
    avgLatencyMs: { type: Number, default: 0 },
    transcript: { type: String, default: "" },
    messages: { type: Array, default: [] },
    toolTraces: { type: [toolTraceSchema], default: [] },
    metadata: { type: Object, default: {} }
  },
  { timestamps: true }
);

voiceCallLogSchema.index({ createdAt: -1 });

const VoiceCallLog = mongoose.model("VoiceCallLog", voiceCallLogSchema);

export default VoiceCallLog;
