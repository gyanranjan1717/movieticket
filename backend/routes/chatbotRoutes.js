import express from 'express';
import {
  sendMessage,
  getChatbotConfig,
  getAIAdminSettings,
  updateAIAdminSettings,
  testAIConnection,
  getLiveProviderModels,
  getVoiceToken,
  startVoiceSession,
  voiceWebhook,
  handleVoiceTurn,
  endVoiceSession
} from '../controllers/chatbotController.js';
import { protectAdmin, protectUser } from '../middleware/auth.js';
import { chatbotRateLimiter } from '../middleware/rateLimiter.js';

const chatbotRouter = express.Router();

/**
 * Public Chat Endpoints
 */
chatbotRouter.post('/message', chatbotRateLimiter, sendMessage);
chatbotRouter.get('/config', getChatbotConfig);

/**
 * Voice AI Agent Endpoints (Vapi + Groq + Browser Round-Robin)
 */
chatbotRouter.post('/voice-token', protectUser, getVoiceToken);
chatbotRouter.post('/voice-session', startVoiceSession);
chatbotRouter.post('/voice-webhook', voiceWebhook);
chatbotRouter.post('/voice-turn', handleVoiceTurn);
chatbotRouter.post('/voice-end', endVoiceSession);

/**
 * Admin AI Management Endpoints
 */
chatbotRouter.get('/admin/settings', protectAdmin, getAIAdminSettings);
chatbotRouter.put('/admin/settings', protectAdmin, updateAIAdminSettings);
chatbotRouter.post('/admin/test-connection', protectAdmin, testAIConnection);
chatbotRouter.get('/admin/live-models', protectAdmin, getLiveProviderModels);

export default chatbotRouter;
