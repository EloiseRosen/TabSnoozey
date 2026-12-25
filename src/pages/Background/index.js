import { findNextWeeklyOccurrence, findNextMonthlyOccurrence } from  '../../timeUtils'

import { canReopen } from '../../snoozeUrl';

const SNOOZED_PREFIX   = 'snoozedTab_';
const RECURRING_PREFIX = 'recurringSnooze_';

// a periodic checkup that repairs anything a failed step left behind (see rehydrateAlarmsAndCatchUp)
const CHECKUP_ALARM   = 'checkup';
const CHECKUP_MINUTES = 30;

/**
 * Every change to existing snoozes happens here in the service worker, one task at a time,
 * in the order the events arrived: alarms going off, the startup/update catch-up, the
 * periodic checkup, and the Snoozed Tabs page's Wake Now and Delete buttons.
 * Each task reads storage and then writes to it. If tasks overlapped, they could act on
 * stale data: open the same tab twice, or write back a schedule the user just deleted.
 * (The popup only adds new snoozes, under new ids, so it doesn't need to go through here.)
 */
let taskQueue = Promise.resolve();
function runExclusive(task) {
  const result = taskQueue.then(task);
  taskQueue = result.catch((error) => console.error('background task failed:', error));
  return result;
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === CHECKUP_ALARM) {
    runExclusive(rehydrateAlarmsAndCatchUp);
  } else if (alarm.name.startsWith(SNOOZED_PREFIX)) {
    runExclusive(() => handleSnoozeAlarm(alarm.name));
  }
});
chrome.runtime.onStartup.addListener(() => runExclusive(rehydrateAlarmsAndCatchUp));
chrome.runtime.onInstalled.addListener(() => runExclusive(rehydrateAlarmsAndCatchUp));
chrome.runtime.onMessage.addListener(handlePageRequest);

/**
 * Carry out a Wake Now or Delete request from the Snoozed Tabs page, in the queue.
 * Replies { ok: true } when done.
 */
function handlePageRequest(message, sender, sendResponse) {
  if (sender.id !== chrome.runtime.id || !message || typeof message.id !== 'string') {
    return false;
  }
  let task;
  switch (message.action) {
    case 'wakeOneOff':      task = () => wakeOneOffNow(message.id); break;
    case 'deleteOneOff':    task = () => deleteOneOff(message.id); break;
    case 'deleteRecurring': task = () => deleteRecurring(message.id); break;
    default: return false;
  }
  runExclusive(task).then(
    () => sendResponse({ ok: true }),
    () => sendResponse({ ok: false })
  );
  return true; // the reply is sent asynchronously
}

/**
 * Read all snoozes and alarms once at the start of a task. Each task keeps this copy up to
 * date as it makes changes; that is safe because tasks run one at a time.
 */
async function loadState() {
  const [items, alarms] = await Promise.all([chrome.storage.local.get(null), chrome.alarms.getAll()]);
  return { items, alarmNames: new Set(alarms.map((alarm) => alarm.name)) };
}

/**
 * Open a snoozed tab. Chrome can be running with no window open (on a Mac it keeps running
 * after the last window closes), and then a tab can't be created, so open a new window
 * instead. Returns whether it opened.
 */
async function openTab(url, active = false) {
  if (!canReopen(url)) return false;
  try {
    await chrome.tabs.create({ url, active });
    return true;
  } catch {
    try {
      await chrome.windows.create({ url, focused: active });
      return true;
    } catch {
      console.error('Could not reopen snoozed tab');
      return false;
    }
  }
}

/** Remove snoozed tab entries and their alarms. */
async function removeSnoozes(ids, state) {
  if (!ids.length) {
    return;
  }
  for (const id of ids) {
    await chrome.alarms.clear(id).catch(() => {});
    state.alarmNames.delete(id);
  }
  await chrome.storage.local.remove(ids);
  for (const id of ids) {
    delete state.items[id];
  }
}

async function ensureAlarm(id, when, state) {
  if (!state.alarmNames.has(id)) {
    await chrome.alarms.create(id, { when });
    state.alarmNames.add(id);
  }
}

/** The ids of the snoozed tab entries that are occurrences of a recurring schedule. */
function occurrenceIdsOf(items, recurringId) {
  return Object.keys(items)
    .filter((key) => key.startsWith(SNOOZED_PREFIX) && items[key] && items[key].recurringId === recurringId)
    .sort();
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
 * Reopen a one-off snooze, then remove it. The tab is opened first so a snooze is never
 * removed without being opened: if it can't be opened, it stays (and is listed on the
 * Snoozed Tabs page) until the next checkup tries again.
 */
async function wakeOneOff(id, state, active = false) {
  const snooze = state.items[id];
  if (!snooze || snooze.recurringId) {
    return;
  }
  if (snooze.url && !(await openTab(snooze.url, active))) {
    return;
  }
  await removeSnoozes([id], state);
}

/**
 * Bring a recurring schedule up to date. If it is due, open the tab once (even if Chrome was
 * closed through several occurrences) and move the schedule on to its next occurrence. Then
 * make sure it has exactly 1 pending occurrence, with an alarm; anything else stored for it
 * (duplicates, or occurrences older versions skipped and left behind) is removed without
 * being opened.
 *
 * Whether a due schedule opens depends only on the schedule, not on its pending occurrence
 * still being stored: that entry may never have been saved (a failed write, or the popup
 * closing between its two writes), and the reminder must not be skipped silently because of it.
 */
async function updateRecurring(recurringId, state, now) {
  const recurring = state.items[recurringId];
  if (!recurring) { // the schedule was deleted: remove what's left of it
    await removeSnoozes(occurrenceIdsOf(state.items, recurringId), state);
    return;
  }
  if (!recurring.config) {
    return;
  }

  const hasTime = Boolean(recurring.nextOccurrence);
  if (!hasTime || recurring.nextOccurrence <= now) {
    // (a schedule saved without a time only opens if one of its occurrences is overdue)
    const isDue = hasTime || occurrenceIdsOf(state.items, recurringId).some((id) => state.items[id].reopenAt <= now);
    if (isDue && !(await openTab(recurring.url))) {
      return; // leave the schedule due, so the next checkup tries again
    }

    const nextOccurrence = findNextOccurrence(recurring.config);
    if (!nextOccurrence) {
      console.error('failed to calculate next occurrence for', recurringId);
      return;
    }
    const next = nextOccurrence.getTime();
    const updated = { ...recurring, nextOccurrence: next };
    // Save the schedule's new time together with its pending occurrence, in one write (all or
    // nothing), so the schedule never moves on without the entry that reopens it. Older
    // occurrences are removed afterwards, by ensureOnePendingOccurrence.
    const changes = { [recurringId]: updated };
    if (!occurrenceIdsOf(state.items, recurringId).some((id) => state.items[id].reopenAt === next)) {
      changes[`${SNOOZED_PREFIX}${crypto.randomUUID()}`] = newOccurrence(recurringId, updated);
    }
    await chrome.storage.local.set(changes);
    Object.assign(state.items, changes);
  }

  await ensureOnePendingOccurrence(recurringId, state);
}

function newOccurrence(recurringId, recurring) {
  return { url: recurring.url, title: recurring.title, reopenAt: recurring.nextOccurrence, recurringId };
}

/**
 * Make sure the schedule's pending occurrence is stored and has its alarm, and only then
 * remove any other occurrences stored for it.
 */
async function ensureOnePendingOccurrence(recurringId, state) {
  const recurring = state.items[recurringId];
  const next = recurring.nextOccurrence;
  const occurrenceIds = occurrenceIdsOf(state.items, recurringId);
  let pendingId = occurrenceIds.find((id) => state.items[id].reopenAt === next);

  if (!pendingId) {
    pendingId = `${SNOOZED_PREFIX}${crypto.randomUUID()}`;
    const occurrence = newOccurrence(recurringId, recurring);
    await chrome.storage.local.set({ [pendingId]: occurrence });
    state.items[pendingId] = occurrence;
  }
  await ensureAlarm(pendingId, next, state);

  await removeSnoozes(occurrenceIds.filter((id) => id !== pendingId), state);
}

/** A snooze's alarm went off. */
async function handleSnoozeAlarm(id) {
  const state = await loadState();
  const snooze = state.items[id];
  if (!snooze) {
    return; // already handled (e.g. by the startup catch-up) or deleted
  }
  if (snooze.recurringId) {
    await updateRecurring(snooze.recurringId, state, Date.now());
  } else {
    await wakeOneOff(id, state);
  }
}

/**
 * Runs when Chrome starts, when the extension is installed or updated, and every
 * CHECKUP_MINUTES. Alarms aren't guaranteed to survive restarts and updates, and any step
 * of a task can fail, so this recreates missing alarms, catches up on snoozes that came due
 * while Chrome was closed (or whose wake-up failed), and repairs every recurring schedule.
 * When everything is in order it changes nothing.
 */
async function rehydrateAlarmsAndCatchUp() {
  const state = await loadState();
  const now = Date.now();

  if (!state.alarmNames.has(CHECKUP_ALARM)) {
    await chrome.alarms.create(CHECKUP_ALARM, { periodInMinutes: CHECKUP_MINUTES });
  }

  // 1. one-off snoozes: open overdue ones once, make sure future ones have alarms
  for (const id of Object.keys(state.items)) {
    const snooze = state.items[id];
    if (!id.startsWith(SNOOZED_PREFIX) || !snooze || snooze.recurringId) continue;
    try {
      if (!snooze.reopenAt || !snooze.url) {
        await removeSnoozes([id], state); // bad entry
      } else if (snooze.reopenAt <= now) {
        await wakeOneOff(id, state);
      } else {
        await ensureAlarm(id, snooze.reopenAt, state);
      }
    } catch (error) {
      console.error('error catching up on snooze', id, error);
    }
  }

  // 2. recurring schedules, plus occurrences whose schedule no longer exists
  const recurringIds = new Set(Object.keys(state.items).filter((id) => id.startsWith(RECURRING_PREFIX)));
  for (const id of Object.keys(state.items)) {
    const snooze = state.items[id];
    if (id.startsWith(SNOOZED_PREFIX) && snooze && snooze.recurringId) {
      recurringIds.add(snooze.recurringId);
    }
  }
  for (const recurringId of recurringIds) {
    try {
      await updateRecurring(recurringId, state, now);
    } catch (error) {
      console.error('error catching up on recurring snooze', recurringId, error);
    }
  }
}

/** Wake Now on the Snoozed Tabs page: open the tab (switching to it) and remove the snooze. */
async function wakeOneOffNow(id) {
  if (!id.startsWith(SNOOZED_PREFIX)) {
    return;
  }
  await wakeOneOff(id, await loadState(), true);
}

/** Delete on the Snoozed Tabs page, for a one-off snooze. */
async function deleteOneOff(id) {
  const state = await loadState();
  if (id.startsWith(SNOOZED_PREFIX) && !(state.items[id] && state.items[id].recurringId)) {
    await removeSnoozes([id], state);
  }
}

/** Delete on the Snoozed Tabs page, for a recurring schedule: remove it and its occurrences. */
async function deleteRecurring(id) {
  if (!id.startsWith(RECURRING_PREFIX)) {
    return;
  }
  const state = await loadState();
  await chrome.storage.local.remove(id);
  delete state.items[id];
  await removeSnoozes(occurrenceIdsOf(state.items, id), state);
}
