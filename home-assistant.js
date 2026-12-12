'use strict';

const { randomUUID } = require('node:crypto');
const { QueuedVideo, ScannerSettings } = require('./models');
const logger = require('./logger');

const THRESHOLD = 15;
const POLL_INTERVAL_MS = 15_000;
const WEBHOOK_TIMEOUT_MS = 10_000;
const WEBHOOK_URL = (process.env.HOME_ASSISTANT_WEBHOOK_URL || '').trim();
let timer = null;

async function evaluateQueueThreshold() {
  try {
    const queueCount = await QueuedVideo.countDocuments({ status: 'PENDING', approvalStatus: 'APPROVED' });
    const now = new Date();

    if (queueCount <= THRESHOLD) {
      await ScannerSettings.updateOne({ _id: 'global' }, { $set: {
        homeAssistantQueueAlertActive: false,
        homeAssistantQueueAlertPendingUntil: null,
        homeAssistantQueueAlertPendingToken: null
      } });
      return;
    }
    if (!WEBHOOK_URL) return;

    const token = randomUUID();
    const claimed = await ScannerSettings.findOneAndUpdate({
      _id: 'global', homeAssistantQueueAlertActive: { $ne: true },
      $or: [
        { homeAssistantQueueAlertPendingUntil: null },
        { homeAssistantQueueAlertPendingUntil: { $lte: now } }
      ]
    }, { $set: {
      homeAssistantQueueAlertPendingUntil: new Date(now.getTime() + WEBHOOK_TIMEOUT_MS + 5000),
      homeAssistantQueueAlertPendingToken: token
    } }, { new: true });
    if (!claimed) return;

    try {
      const response = await fetch(WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          event: 'import_queue_threshold_exceeded',
          queue_count: queueCount,
          threshold: THRESHOLD
        }),
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS)
      });
      if (!response.ok) throw new Error(`Home Assistant webhook returned HTTP ${response.status}`);

      await ScannerSettings.updateOne({ _id: 'global', homeAssistantQueueAlertPendingToken: token }, { $set: {
        homeAssistantQueueAlertActive: true,
        homeAssistantQueueAlertTriggeredAt: new Date(),
        homeAssistantQueueAlertCount: queueCount,
        homeAssistantQueueAlertPendingUntil: null,
        homeAssistantQueueAlertPendingToken: null
      } });
      logger.info('home_assistant_queue_webhook_triggered', { queueCount, threshold: THRESHOLD });
    } catch (error) {
      await ScannerSettings.updateOne({ _id: 'global', homeAssistantQueueAlertPendingToken: token }, { $set: {
        homeAssistantQueueAlertPendingUntil: null,
        homeAssistantQueueAlertPendingToken: null
      } });
      logger.warn('home_assistant_queue_webhook_failed', { queueCount, threshold: THRESHOLD, message: error.message });
    }
  } catch (error) {
    logger.warn('home_assistant_queue_check_failed', { message: error.message });
  }
}

function start() {
  if (!WEBHOOK_URL) {
    logger.info('home_assistant_queue_webhook_disabled', { reason: 'HOME_ASSISTANT_WEBHOOK_URL is not configured' });
    return;
  }
  if (timer) clearInterval(timer);
  evaluateQueueThreshold();
  timer = setInterval(evaluateQueueThreshold, POLL_INTERVAL_MS);
  timer.unref?.();
  logger.info('home_assistant_queue_webhook_monitor_started', { threshold: THRESHOLD, pollIntervalMs: POLL_INTERVAL_MS });
}

module.exports = { start, evaluateQueueThreshold, THRESHOLD };
