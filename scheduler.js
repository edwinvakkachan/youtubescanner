'use strict';

const { ScannerSettings } = require('./models');
const scanner = require('./scanner');
const logger = require('./logger');

let timer = null;
let nextScanAt = null;
const TIME_ZONE = 'Asia/Kolkata';
const START_HOUR = 7, START_MINUTE = 30, STOP_START_HOUR = 18, CUTOFF_HOUR = 22;

function indiaDateParts(date) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  return Object.fromEntries(parts.filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)]));
}
function indiaLocalDate(year, month, day, hour, minute = 0) {
  // India has a fixed UTC+05:30 offset and does not observe daylight saving.
  return new Date(Date.UTC(year, month - 1, day, hour, minute) - 330 * 60 * 1000);
}
function eligibleScanTime(candidate) {
  const p = indiaDateParts(candidate);
  const minuteOfDay = p.hour * 60 + p.minute;
  const opensAt = indiaLocalDate(p.year, p.month, p.day, START_HOUR, START_MINUTE);
  const closesStartsAt = indiaLocalDate(p.year, p.month, p.day, STOP_START_HOUR);
  if (candidate < opensAt) return opensAt;
  if (candidate >= closesStartsAt) {
    const tomorrow = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
    return indiaLocalDate(tomorrow.getUTCFullYear(), tomorrow.getUTCMonth() + 1, tomorrow.getUTCDate(), START_HOUR, START_MINUTE);
  }
  return candidate;
}
function cutoffAt(date) {
  const p = indiaDateParts(date);
  return indiaLocalDate(p.year, p.month, p.day, CUTOFF_HOUR);
}
function isScanStartAllowed(date = new Date()) {
  const p = indiaDateParts(date);
  const minuteOfDay = p.hour * 60 + p.minute;
  return minuteOfDay >= START_HOUR * 60 + START_MINUTE && minuteOfDay < STOP_START_HOUR * 60;
}
function getRunDeadline(date = new Date()) { return cutoffAt(date); }

async function getSettings() {
  let settings = await ScannerSettings.findById('global').lean();
  if (settings) {
    if (settings.scanIntervalMinutes === 360) {
      settings = await ScannerSettings.findByIdAndUpdate('global', { $set: { scanIntervalMinutes: 480 } }, { new: true }).lean();
    }
    return settings;
  }
  try { return (await ScannerSettings.create({ _id: 'global' })).toObject(); }
  catch (error) {
    if (error.code !== 11000) throw error;
    settings = await ScannerSettings.findById('global').lean();
    if (!settings) throw error;
    return settings;
  }
}

function clearTimer() {
  if (timer) clearTimeout(timer);
  timer = null;
  nextScanAt = null;
}

function schedule(settings) {
  clearTimer();
  if (!settings.autoScanEnabled) {
    logger.info('automatic_scanning_disabled');
    return;
  }
  const intervalMinutes = settings.scanIntervalMinutes || 480;
  nextScanAt = eligibleScanTime(new Date(Date.now() + intervalMinutes * 60 * 1000));
  logger.info('automatic_scan_scheduled', { intervalMinutes, timeZone: TIME_ZONE, startWindow: '07:30-18:00', nextScanAt: nextScanAt.toISOString() });
  const delayMs = Math.max(0, nextScanAt.getTime() - Date.now());
  timer = setTimeout(async () => {
    timer = null;
    const startedAt = new Date();
    logger.info('automatic_scan_started', { scheduledAt: nextScanAt?.toISOString() || null });
    try {
      await scanner.scanAll({ deadlineAt: cutoffAt(startedAt) });
      logger.info('automatic_scan_finished', { durationMs: Date.now() - startedAt.getTime() });
    } catch (error) {
      logger.error('automatic_scan_failed', { message: error.message, stack: error.stack });
    }
    nextScanAt = null;
    try { schedule(await getSettings()); }
    catch (error) { logger.error('automatic_scan_reschedule_failed', { message: error.message }); }
  }, delayMs);
  timer.unref?.();
}

async function startScheduler() {
  const settings = await getSettings();
  logger.info('automatic_scan_settings_loaded', { autoScanEnabled: settings.autoScanEnabled, intervalMinutes: settings.scanIntervalMinutes });
  schedule(settings);
}

async function updateSettings(updates) {
  await getSettings();
  const settings = await ScannerSettings.findByIdAndUpdate('global', { $set: updates }, { new: true, runValidators: true }).lean();
  schedule(settings);
  return settings;
}

function getNextScanAt() { return nextScanAt; }

module.exports = { startScheduler, getSettings, updateSettings, getNextScanAt, isScanStartAllowed, getRunDeadline };
