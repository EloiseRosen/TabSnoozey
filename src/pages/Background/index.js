import { findNextWeeklyOccurrence, findNextMonthlyOccurrence } from  '../../timeUtils'

const SNOOZED_PREFIX   = 'snoozedTab_';
const RECURRING_PREFIX = 'recurringSnooze_';

/**
 * Run background tasks one at a time, in the order their events arrived.
 * When Chrome starts after a snooze was due, its alarm (if it survived the restart)
 * can fire while the startup catch-up is running, and an update can add an
 * onInstalled catch-up too. Each task reads storage and then writes it, so if they
 * overlapped, more than one could see the same snooze and open its tab.
 */
let taskQueue = Promise.resolve();
function runExclusive(task) {
  const result = taskQueue.then(task);
  taskQueue = result.catch(() => {});
  return result;
}

chrome.alarms.onAlarm.addListener((alarm) => runExclusive(() => handleAlarm(alarm)));
chrome.runtime.onStartup.addListener(() => runExclusive(rehydrateAlarmsAndCatchUp));
chrome.runtime.onInstalled.addListener(() => runExclusive(rehydrateAlarmsAndCatchUp));

/**
 * A snooze's alarm went off: reopen its tab, and for a recurring snooze, schedule
 * the next occurrence.
 */
async function handleAlarm(alarm) {
  if (!alarm.name.startsWith(SNOOZED_PREFIX)) {
    return;
  }
  try {
    const snoozeId = alarm.name;
    const result = await chrome.storage.local.get(snoozeId);
    const snoozeInfo = result[snoozeId];
    if (!snoozeInfo || !snoozeInfo.url) {
      return;
    }

    // if this is part of a recurring schedule, check if the recurring schedule still exists
    if (snoozeInfo.recurringId) {
      const recurringResult = await chrome.storage.local.get(snoozeInfo.recurringId);
      if (!recurringResult[snoozeInfo.recurringId]) { // the recurring schedule has been deleted; don't reopen the tab
        await chrome.storage.local.remove(snoozeId);
        return;
      }
    }

    const claimed = await claimSnoozeOnce(snoozeId);
    if (!claimed) {
      return; // already handled, e.g. by the startup catch-up
    }
    await openTab(claimed.url);

    if (claimed.recurringId) {
      await scheduleNextRecurrence(claimed.recurringId);
    }
  } catch (error) {
    console.error('error handling snoozed tab alarm:', error);
  }
}

/**
 * Open a snoozed tab in the background. An error is logged rather than thrown, so a
 * recurring schedule still moves on to its next occurrence.
 */
async function openTab(url) {
  try {
    await chrome.tabs.create({ url, active: false });
  } catch (error) {
    console.error('error reopening tab:', url, error);
  }
}

/**
 * Return the Date of the next occurrence of a recurring schedule, or null if it can't
 * be calculated.
 */
function findNextOccurrence(config) {
  const [hour, minute] = config.time.split(':').map(Number);
  if (config.type === 'WEEKLY') {
    return findNextWeeklyOccurrence(config.days, hour, minute);
  }
  if (config.type === 'MONTHLY') {
    return findNextMonthlyOccurrence(config.day, hour, minute);
  }
  return null;
}

/**
 * Move a recurring schedule on to its next occurrence after now (not needed for one-off
 * snoozes), and make sure that occurrence is stored and has an alarm.
 */
async function scheduleNextRecurrence(recurringId) {
  try {
    const result = await chrome.storage.local.get(recurringId);
    const recurringInfo = result[recurringId];
    if (!recurringInfo || !recurringInfo.config) {
      console.log(`recurring schedule ${recurringId} no longer exists.`);
      return; // the recurring schedule has been deleted
    }

    const nextOccurrence = findNextOccurrence(recurringInfo.config);
    if (!nextOccurrence) {
      console.error('failed to calculate next occurrence for', recurringId);
      return;
    }

    recurringInfo.nextOccurrence = nextOccurrence.getTime();
    await chrome.storage.local.set({ [recurringId]: recurringInfo });
    await ensureOnePendingOccurrence(recurringId, recurringInfo);
  } catch (error) {
    console.error('error scheduling next occurrence of recurring snooze:', error);
  }
}

/**
 * Make sure a recurring schedule has exactly 1 pending occurrence: a snoozed tab entry
 * at the schedule's nextOccurrence, with an alarm. Any other entries for the schedule
 * (duplicates, or occurrences that older versions skipped and left behind) are removed
 * along with their alarms.
 */
async function ensureOnePendingOccurrence(recurringId, recurringInfo) {
  const next = recurringInfo.nextOccurrence;
  const allItems = await chrome.storage.local.get(null);

  const occurrenceIds = Object.keys(allItems)
    .filter((key) => key.startsWith(SNOOZED_PREFIX) && allItems[key] && allItems[key].recurringId === recurringId)
    .sort();
  let pendingId = occurrenceIds.find((key) => allItems[key].reopenAt === next) || null;

  for (const key of occurrenceIds) {
    if (key !== pendingId) {
      await chrome.alarms.clear(key).catch(() => {});
      await chrome.storage.local.remove(key);
    }
  }

  if (!pendingId) {
    pendingId = `${SNOOZED_PREFIX}${crypto.randomUUID()}`;
    await chrome.storage.local.set({
      [pendingId]: {
        url: recurringInfo.url,
        title: recurringInfo.title,
        reopenAt: next,
        recurringId: recurringId
      }
    });
  }

  const alarm = await chrome.alarms.get(pendingId);
  if (!alarm) {
    await chrome.alarms.create(pendingId, { when: next });
  }
}

/**
 * Claim a snoozed tab so it can be opened only once.
 * Clear pending alarm for the id (if applicable) and remove the entry in local storage before returning it.
 * If the entry were already removed, return null (another path claimed it).
 */
async function claimSnoozeOnce(snoozeId) {
  try {
    const res = await chrome.storage.local.get(snoozeId);
    const info = res[snoozeId];
    if (!info) {
      return null;
    }
    await chrome.alarms.clear(snoozeId).catch(() => {});
    await chrome.storage.local.remove(snoozeId);
    return info;
  } catch (e) {
    console.error('claimSnoozeOnce failed for', snoozeId, e);
    return null;
  }
}

/**
 * Runs when Chrome starts and when the extension is installed or updated.
 * Alarms aren't guaranteed to survive restarts and updates, so recreate missing ones,
 * and catch up on snoozes that came due while Chrome was closed:
 *   - each overdue one-off snooze opens once
 *   - each recurring schedule whose occurrence was missed opens once (even if several
 *     were missed) and moves on to its next occurrence
 * Afterwards every recurring schedule has exactly 1 pending occurrence.
 */
async function rehydrateAlarmsAndCatchUp() {
  try {
    const allItems = await chrome.storage.local.get(null);
    const now = Date.now();

    // 1. handle one-off snoozes first
    for (const [key, value] of Object.entries(allItems)) {
      if (!key.startsWith(SNOOZED_PREFIX)) continue;
      const snooze = value;
      if (!snooze || snooze.recurringId) continue; // recurring handled below
      const when = snooze.reopenAt;

      if (!when || !snooze.url) {
        // bad entry -> clean up
        await chrome.storage.local.remove(key);
        continue;
      }

      if (when <= now) {
        // overdue/missed: claim, then open once
        const claimed = await claimSnoozeOnce(key);
        if (claimed && claimed.url) {
          await openTab(claimed.url);
        }
      } else {
        // future: ensure alarm still exists
        const alarm = await chrome.alarms.get(key);
        if (!alarm) {
          await chrome.alarms.create(key, { when });
        }
      }
    }

    // 2. recurring schedules
    for (const [recKey, recurring] of Object.entries(allItems)) {
      if (!recKey.startsWith(RECURRING_PREFIX)) continue;
      if (!recurring || !recurring.config) continue;

      const isDue = !recurring.nextOccurrence || recurring.nextOccurrence <= now;
      if (!isDue) {
        // nothing missed. This also removes leftovers from occurrences older versions skipped
        await ensureOnePendingOccurrence(recKey, recurring);
        continue;
      }

      // the current occurrence came due while Chrome was closed: open the tab once,
      // even if several occurrences were missed, then move on to the next occurrence
      const overdueIds = Object.keys(allItems).filter((key) =>
        key.startsWith(SNOOZED_PREFIX) &&
        allItems[key] &&
        allItems[key].recurringId === recKey &&
        allItems[key].reopenAt <= now
      );
      let reopened = false;
      for (const key of overdueIds) {
        const claimed = await claimSnoozeOnce(key);
        if (!reopened && claimed && claimed.url) {
          await openTab(claimed.url);
          reopened = true;
        }
      }
      await scheduleNextRecurrence(recKey);
    }
  } catch (err) {
    console.error('rehydrateAlarmsAndCatchUp failed:', err);
  }
}
