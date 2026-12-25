// Tests for the background service worker (src/pages/Background/index.js): when
// snoozed tabs reopen, and what is left in storage afterwards.
//
// The real code runs against a simulated chrome API in which every storage and alarm
// call takes a random few milliseconds, so events that overlap (an alarm going off
// during the startup catch-up, Delete clicked while a task runs, ...) interleave
// differently on every run. Each scenario runs RUNS times with seeded randomness, so
// a failure names the seed that reproduces it.
//
// Run with: npm test

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const webpack = require('webpack');

const RUNS = Number(process.env.TEST_RUNS) || 25; // runs per scenario
const MIN = 60e3;
const DAY = 864e5;
const EXTENSION_ID = 'tab-snoozey-test';

let BUNDLE;

// compile the background script the same way the extension does (resolving its imports)
before(async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tab-snoozey-test-'));
  const compiler = webpack({
    mode: 'none',
    target: 'webworker',
    entry: path.join(__dirname, '..', 'src', 'pages', 'Background', 'index.js'),
    output: { path: outDir, filename: 'background.js' },
  });
  await new Promise((resolve, reject) => {
    compiler.run((err, stats) => {
      compiler.close(() => {});
      if (err || stats.hasErrors()) reject(err || new Error(stats.toString('errors-only')));
      else resolve();
    });
  });
  BUNDLE = fs.readFileSync(path.join(outDir, 'background.js'), 'utf8');
  fs.rmSync(outDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// simulated chrome API
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function seededRandom(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * options:
 *   windows: number of open browser windows (0 = Chrome running with no window, as on a Mac)
 *   openFails: tabs.create and windows.create both fail
 *   failOnce: { [method]: true } makes the next call to that storage method throw, e.g. { remove: true }
 *   failWriteAt: k makes the k-th write (storage set/remove, alarm create/clear; counting from 1) throw
 *   crashAfter: k stops the service worker after k chrome API calls: later calls never complete
 *   clock: how far (ms) the extension's clock is ahead of real time, e.g. a day later
 */
function createEnv({ storage = {}, alarms = [], windows = 1, openFails = false, failOnce = {}, failWriteAt, crashAfter, clock = 0 }, random) {
  const env = {
    clock,
    now: () => Date.now() + clock,
    calls: 0,
    writeAttempts: 0,
    failWriteAt,
    crashAfter,
    storage: structuredClone(storage),
    alarms: new Map(alarms.map((a) => [a.name, { ...a }])),
    opened: [], // { url, via: 'tab' | 'window' }
    writes: 0,
    storageReadsAll: 0,
    windows,
    openFails,
    failOnce: { ...failOnce },
    listeners: { alarm: [], startup: [], installed: [], message: [] },
    errors: [],
    inFlight: 0,
  };
  const call = async (fn, { write = false } = {}) => {
    env.inFlight++;
    try {
      await sleep(Math.floor(random() * 4));
    } finally {
      env.inFlight--;
    }
    if (env.crashAfter !== undefined && env.calls >= env.crashAfter) {
      return new Promise(() => {}); // the service worker was stopped
    }
    env.calls++;
    if (write && ++env.writeAttempts === env.failWriteAt) {
      throw new Error(`simulated failure of write #${env.failWriteAt}`);
    }
    return fn();
  };
  const write = { write: true };
  const maybeFail = (method) => {
    if (env.failOnce[method]) {
      env.failOnce[method] = false;
      throw new Error(`simulated storage.${method} failure`);
    }
  };
  env.chrome = {
    storage: {
      local: {
        get: (keys) => call(() => {
          maybeFail('get');
          if (keys == null) {
            env.storageReadsAll++;
            return structuredClone(env.storage);
          }
          const out = {};
          for (const k of [].concat(keys)) if (k in env.storage) out[k] = structuredClone(env.storage[k]);
          return out;
        }),
        set: (items) => call(() => {
          maybeFail('set');
          env.writes++;
          Object.assign(env.storage, structuredClone(items)); // all keys or none, as in Chrome
        }, write),
        remove: (keys) => call(() => {
          maybeFail('remove');
          env.writes++;
          for (const k of [].concat(keys)) delete env.storage[k];
        }, write),
      },
    },
    alarms: {
      create: (name, info) => call(() => {
        env.writes++;
        env.alarms.set(name, { name, scheduledTime: info.when ?? env.now() + info.periodInMinutes * MIN, periodInMinutes: info.periodInMinutes });
      }, write),
      get: (name) => call(() => (env.alarms.has(name) ? { ...env.alarms.get(name) } : undefined)),
      getAll: () => call(() => [...env.alarms.values()].map((a) => ({ ...a }))),
      clear: (name) => call(() => {
        env.writes++;
        return env.alarms.delete(name);
      }, write),
      onAlarm: { addListener: (fn) => env.listeners.alarm.push(fn) },
    },
    tabs: {
      create: ({ url }) => call(() => {
        if (env.openFails) throw new Error('simulated failure');
        if (env.windows === 0) throw new Error('No current window');
        env.opened.push({ url, via: 'tab' });
      }),
    },
    windows: {
      create: ({ url }) => call(() => {
        if (env.openFails) throw new Error('simulated failure');
        env.windows++;
        env.opened.push({ url, via: 'window' });
      }),
    },
    runtime: {
      id: EXTENSION_ID,
      onStartup: { addListener: (fn) => env.listeners.startup.push(fn) },
      onInstalled: { addListener: (fn) => env.listeners.installed.push(fn) },
      onMessage: { addListener: (fn) => env.listeners.message.push(fn) },
    },
  };

  // the extension's clock (Date.now() and new Date()), `clock` ms ahead of real time
  const RealDate = Date;
  class ExtensionDate extends RealDate {
    constructor(...args) {
      if (args.length) super(...args);
      else super(RealDate.now() + env.clock);
    }
    static now() {
      return RealDate.now() + env.clock;
    }
  }

  const sandbox = {
    Date: ExtensionDate,
    URL,
    chrome: env.chrome,
    crypto: globalThis.crypto,
    console: { log() {}, info() {}, warn() {}, error: (...args) => env.errors.push(args.map(String).join(' ')) },
    setTimeout,
    clearTimeout,
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(BUNDLE, sandbox);
  return env;
}

/**
 * Quit Chrome and start it again `advanceMs` later: a fresh service worker on the same
 * stored data. Alarms are kept (as Chrome usually does) or lost, and any alarm whose time
 * passed while Chrome was closed goes off at startup.
 */
function restartChrome(env, { advanceMs, keepAlarms, random }) {
  const next = createEnv({
    storage: env.storage,
    alarms: keepAlarms ? [...env.alarms.values()] : [],
    clock: env.clock + advanceMs,
  }, random);
  fire.startup(next);
  for (const alarm of [...next.alarms.values()]) {
    if (!alarm.periodInMinutes && alarm.scheduledTime <= next.now()) fire.alarm(next, alarm.name);
  }
  return next;
}

// events, delivered the way Chrome delivers them
const fire = {
  startup: (env) => env.listeners.startup.forEach((fn) => fn()),
  installed: (env) => env.listeners.installed.forEach((fn) => fn({ reason: 'update' })),
  alarm: (env, name) => {
    const alarm = env.alarms.get(name) || { name, scheduledTime: env.now() };
    if (!alarm.periodInMinutes) env.alarms.delete(name); // one-time alarms are removed when they go off
    env.listeners.alarm.forEach((fn) => fn(alarm));
  },
  checkup: (env) => fire.alarm(env, 'checkup'),
};

/** what the Snoozed Tabs page does: chrome.runtime.sendMessage, resolving with the reply */
function sendFromPage(env, message, senderId = EXTENSION_ID) {
  return new Promise((resolve) => {
    let replied = false;
    // Chrome serializes replies, so they arrive as plain objects
    const reply = (response) => { replied = true; resolve(response === undefined ? undefined : JSON.parse(JSON.stringify(response))); };
    const isAsync = env.listeners.message.map((fn) => fn(message, { id: senderId }, reply)).some((r) => r === true);
    if (!isAsync && !replied) resolve(undefined);
  });
}

/** wait until no simulated call has been in flight for a while */
async function settle(env) {
  for (let quiet = 0; quiet < 5;) {
    await sleep(5);
    quiet = env.inFlight === 0 ? quiet + 1 : 0;
  }
}

// ---------------------------------------------------------------------------
// building stored data the way the popup does
// ---------------------------------------------------------------------------

const pad = (n) => String(n).padStart(2, '0');
const floorToMinute = (t) => Math.floor(t / MIN) * MIN;
const plusDays = (t, n) => { const d = new Date(t); d.setDate(d.getDate() + n); return d.getTime(); }; // same wall-clock time
const hhmm = (t) => `${pad(new Date(t).getHours())}:${pad(new Date(t).getMinutes())}`;
function weeklyAt(t) {
  const days = Array(7).fill(false);
  days[new Date(t).getDay()] = true;
  return { type: 'WEEKLY', days, time: hhmm(t) };
}
const monthlyAt = (t) => ({ type: 'MONTHLY', day: new Date(t).getDate(), time: hhmm(t) });
const schedule = (url, config, nextOccurrence) => ({ url, title: `title ${url}`, config, nextOccurrence });
const occurrence = (url, reopenAt, recurringId) => ({ url, title: `title ${url}`, reopenAt, recurringId });
const oneOff = (url, reopenAt) => ({ url, title: `title ${url}`, reopenAt });

const openedUrls = (env) => env.opened.map((o) => o.url).sort();

/**
 * The state every task should leave behind: each recurring schedule has exactly one pending
 * occurrence, at its nextOccurrence (in the future); every snoozed tab has an alarm at its
 * time; every snooze alarm has a snoozed tab; and the periodic checkup alarm exists.
 */
function assertConsistent(env) {
  const now = env.now();
  for (const [id, value] of Object.entries(env.storage)) {
    if (!id.startsWith('recurringSnooze_')) continue;
    const occurrences = Object.values(env.storage).filter((v) => v.recurringId === id);
    assert.equal(occurrences.length, 1, `${id} should have exactly 1 pending occurrence`);
    assert.ok(value.nextOccurrence > now, `${id} nextOccurrence should be in the future`);
    assert.equal(occurrences[0].reopenAt, value.nextOccurrence, `${id} occurrence should be at nextOccurrence`);
  }
  for (const [id, value] of Object.entries(env.storage)) {
    if (!id.startsWith('snoozedTab_')) continue;
    assert.ok(!value.recurringId || value.recurringId in env.storage, `${id} belongs to a schedule that doesn't exist`);
    assert.equal(env.alarms.get(id)?.scheduledTime, value.reopenAt, `${id} should have an alarm at its time`);
  }
  for (const name of env.alarms.keys()) {
    if (name !== 'checkup') assert.ok(name in env.storage, `alarm ${name} has no snoozed tab`);
  }
  assert.ok(env.alarms.get('checkup')?.periodInMinutes > 0, 'checkup alarm should exist');
}

const CHECKUP = { name: 'checkup', scheduledTime: Date.now() + 30 * MIN, periodInMinutes: 30 };

/**
 * Register a test that runs a scenario RUNS times. `make()` returns
 * { storage, alarms, windows, openFails, failOnce, act(env), check(env, initialStorage) }.
 */
function scenario(name, make) {
  test(name, async () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      const s = make();
      const env = createEnv(s, seededRandom(seed));
      try {
        await s.act(env);
        await settle(env);
        await s.check(env, s.storage);
        if (!s.allowErrors) assert.deepEqual(env.errors, [], 'background logged errors');
      } catch (error) {
        error.message = `[seed ${seed}] ${error.message}\nopened: ${JSON.stringify(env.opened)}`;
        throw error;
      }
    }
  });
}

// ---------------------------------------------------------------------------
// recurring snoozes missed while Chrome was closed
// ---------------------------------------------------------------------------

function missedWeekly() {
  const T = floorToMinute(Date.now() - 3 * 3600e3);
  return {
    T,
    storage: {
      recurringSnooze_R: schedule('https://r/', weeklyAt(T), T),
      snoozedTab_O: occurrence('https://r/', T, 'recurringSnooze_R'),
    },
  };
}

scenario('missed recurring occurrence (alarm lost in restart) opens once at startup and moves to next week', () => {
  const { T, storage } = missedWeekly();
  return {
    storage,
    act: (env) => fire.startup(env),
    check: (env) => {
      assert.deepEqual(openedUrls(env), ['https://r/']);
      assert.equal(env.storage.recurringSnooze_R.nextOccurrence, plusDays(T, 7));
      assertConsistent(env);
    },
  };
});

scenario('missed recurring occurrence whose alarm survived, going off during the catch-up, opens once', () => {
  const { T, storage } = missedWeekly();
  return {
    storage,
    alarms: [{ name: 'snoozedTab_O', scheduledTime: T }],
    act: (env) => { fire.startup(env); fire.alarm(env, 'snoozedTab_O'); },
    check: (env) => { assert.deepEqual(openedUrls(env), ['https://r/']); assertConsistent(env); },
  };
});

scenario('update at startup (onInstalled + onStartup + surviving alarm together) opens once', () => {
  const { T, storage } = missedWeekly();
  return {
    storage,
    alarms: [{ name: 'snoozedTab_O', scheduledTime: T }],
    act: (env) => { fire.alarm(env, 'snoozedTab_O'); fire.installed(env); fire.startup(env); },
    check: (env) => { assert.deepEqual(openedUrls(env), ['https://r/']); assertConsistent(env); },
  };
});

scenario('missed monthly occurrence opens once and moves to next month', () => {
  const T = floorToMinute(Date.now() - 3 * 3600e3);
  return {
    storage: {
      recurringSnooze_M: schedule('https://m/', monthlyAt(T), T),
      snoozedTab_O: occurrence('https://m/', T, 'recurringSnooze_M'),
    },
    act: (env) => fire.startup(env),
    check: (env) => {
      assert.deepEqual(openedUrls(env), ['https://m/']);
      assert.ok(env.storage.recurringSnooze_M.nextOccurrence > Date.now() + 27 * DAY);
      assertConsistent(env);
    },
  };
});

scenario('leftover from an older version, plus a newly missed occurrence: opens once, both removed', () => {
  const { storage, T } = missedWeekly();
  storage.snoozedTab_L = occurrence('https://r/', plusDays(T, -7), 'recurringSnooze_R');
  return {
    storage,
    act: (env) => fire.startup(env),
    check: (env) => {
      assert.deepEqual(openedUrls(env), ['https://r/']);
      assert.ok(!('snoozedTab_L' in env.storage) && !('snoozedTab_O' in env.storage));
      assertConsistent(env);
    },
  };
});

function scheduleWithLeftover() {
  const T = floorToMinute(Date.now() - 3 * 3600e3);
  const N = plusDays(T, 7);
  return {
    T,
    N,
    storage: {
      recurringSnooze_R: schedule('https://r/', weeklyAt(T), N),
      snoozedTab_P: occurrence('https://r/', N, 'recurringSnooze_R'),
      snoozedTab_L: occurrence('https://r/', T, 'recurringSnooze_R'), // left behind by 1.0.3/1.0.4
    },
  };
}

scenario('update removes a leftover from an older version without opening it', () => {
  const { N, storage } = scheduleWithLeftover();
  return {
    storage,
    alarms: [{ name: 'snoozedTab_P', scheduledTime: N }],
    act: (env) => fire.installed(env),
    check: (env, initial) => {
      assert.deepEqual(env.opened, []);
      assert.ok(!('snoozedTab_L' in env.storage));
      assert.deepEqual(env.storage.snoozedTab_P, initial.snoozedTab_P);
      assert.deepEqual(env.storage.recurringSnooze_R, initial.recurringSnooze_R);
      assertConsistent(env);
    },
  };
});

scenario("a leftover's stale alarm going off before the startup cleanup doesn't open it", () => {
  const { T, N, storage } = scheduleWithLeftover();
  return {
    storage,
    alarms: [{ name: 'snoozedTab_P', scheduledTime: N }, { name: 'snoozedTab_L', scheduledTime: T }],
    act: (env) => { fire.alarm(env, 'snoozedTab_L'); fire.startup(env); },
    check: (env) => { assert.deepEqual(env.opened, []); assertConsistent(env); },
  };
});

scenario('a due schedule opens even if its pending occurrence was never stored', () => {
  const T = floorToMinute(Date.now() - 3 * 3600e3);
  return {
    storage: {
      recurringSnooze_R: schedule('https://r/', weeklyAt(T), T),
      snoozedTab_L: occurrence('https://r/', plusDays(T, -7), 'recurringSnooze_R'), // only an older one
      recurringSnooze_S: schedule('https://s/', weeklyAt(T), T), // none at all (e.g. the popup closed between its two writes)
    },
    act: (env) => fire.startup(env),
    check: (env) => {
      assert.deepEqual(openedUrls(env), ['https://r/', 'https://s/']);
      assert.equal(env.storage.recurringSnooze_R.nextOccurrence, plusDays(T, 7));
      assert.equal(env.storage.recurringSnooze_S.nextOccurrence, plusDays(T, 7));
      assertConsistent(env);
    },
  };
});

scenario('duplicate pending occurrences are reduced to one', () => {
  const N = floorToMinute(Date.now() + 2 * DAY);
  return {
    storage: {
      recurringSnooze_R: schedule('https://r/', weeklyAt(N), N),
      snoozedTab_A: occurrence('https://r/', N, 'recurringSnooze_R'),
      snoozedTab_B: occurrence('https://r/', N, 'recurringSnooze_R'),
    },
    alarms: [{ name: 'snoozedTab_A', scheduledTime: N }, { name: 'snoozedTab_B', scheduledTime: N }],
    act: (env) => fire.startup(env),
    check: (env) => { assert.deepEqual(env.opened, []); assertConsistent(env); },
  };
});

scenario('occurrences of a deleted schedule are removed at startup', () => {
  const N = floorToMinute(Date.now() + DAY);
  return {
    storage: { snoozedTab_O: occurrence('https://gone/', N, 'recurringSnooze_GONE') },
    alarms: [{ name: 'snoozedTab_O', scheduledTime: N }],
    act: (env) => fire.startup(env),
    check: (env) => { assert.deepEqual(env.storage, {}); assertConsistent(env); },
  };
});

// ---------------------------------------------------------------------------
// normal operation
// ---------------------------------------------------------------------------

scenario('recurring alarm going off opens once and schedules next week', () => {
  const T = floorToMinute(Date.now());
  return {
    storage: {
      recurringSnooze_R: schedule('https://r/', weeklyAt(T), T),
      snoozedTab_O: occurrence('https://r/', T, 'recurringSnooze_R'),
    },
    alarms: [{ name: 'snoozedTab_O', scheduledTime: T }, CHECKUP],
    act: (env) => fire.alarm(env, 'snoozedTab_O'),
    check: (env) => {
      assert.deepEqual(openedUrls(env), ['https://r/']);
      assert.equal(env.storage.recurringSnooze_R.nextOccurrence, plusDays(T, 7));
      assertConsistent(env);
    },
  };
});

scenario('one-off alarm going off opens once and removes the snooze', () => {
  const T = Date.now();
  return {
    storage: { snoozedTab_X: oneOff('https://x/', T) },
    alarms: [{ name: 'snoozedTab_X', scheduledTime: T }],
    act: (env) => fire.alarm(env, 'snoozedTab_X'),
    check: (env) => { assert.deepEqual(openedUrls(env), ['https://x/']); assert.deepEqual(env.storage, {}); },
  };
});

scenario('one-off that came due while Chrome was closed opens once, even if its alarm also goes off', () => {
  const T = Date.now() - 3600e3;
  return {
    storage: { snoozedTab_X: oneOff('https://x/', T) },
    alarms: [{ name: 'snoozedTab_X', scheduledTime: T }],
    act: (env) => { fire.startup(env); fire.alarm(env, 'snoozedTab_X'); },
    check: (env) => { assert.deepEqual(openedUrls(env), ['https://x/']); assert.deepEqual(env.storage, {}); assertConsistent(env); },
  };
});

scenario('alarm for an occurrence of a deleted schedule opens nothing and removes it', () => {
  const T = Date.now();
  return {
    storage: { snoozedTab_O: occurrence('https://r/', T, 'recurringSnooze_GONE') },
    alarms: [{ name: 'snoozedTab_O', scheduledTime: T }],
    act: (env) => fire.alarm(env, 'snoozedTab_O'),
    check: (env) => { assert.deepEqual(env.opened, []); assert.deepEqual(env.storage, {}); },
  };
});

scenario('startup with nothing due and alarms lost: nothing opens, data unchanged, alarms recreated', () => {
  const N1 = floorToMinute(Date.now() + DAY);
  const N2 = floorToMinute(Date.now() + 3 * DAY);
  const N3 = floorToMinute(Date.now() + 40 * DAY);
  return {
    storage: {
      snoozedTab_Y: oneOff('https://y/', N1),
      recurringSnooze_W: schedule('https://w/', weeklyAt(N2), N2),
      snoozedTab_W: occurrence('https://w/', N2, 'recurringSnooze_W'),
      recurringSnooze_M: schedule('https://m/', monthlyAt(N3), N3),
      snoozedTab_M: occurrence('https://m/', N3, 'recurringSnooze_M'),
    },
    act: (env) => { fire.installed(env); fire.startup(env); },
    check: (env, initial) => { assert.deepEqual(env.opened, []); assert.deepEqual(env.storage, initial); assertConsistent(env); },
  };
});

scenario('several snoozes due at startup: each opens exactly once', () => {
  const T = floorToMinute(Date.now() - 2 * 3600e3);
  return {
    storage: {
      snoozedTab_X1: oneOff('https://x1/', T),
      snoozedTab_X2: oneOff('https://x2/', T + MIN),
      recurringSnooze_R: schedule('https://r/', weeklyAt(T), T),
      snoozedTab_O: occurrence('https://r/', T, 'recurringSnooze_R'),
      recurringSnooze_M: schedule('https://m/', monthlyAt(T), T),
      snoozedTab_P: occurrence('https://m/', T, 'recurringSnooze_M'),
    },
    alarms: [{ name: 'snoozedTab_X1', scheduledTime: T }, { name: 'snoozedTab_O', scheduledTime: T }],
    act: (env) => { fire.installed(env); fire.startup(env); fire.alarm(env, 'snoozedTab_X1'); fire.alarm(env, 'snoozedTab_O'); },
    check: (env) => {
      assert.deepEqual(openedUrls(env), ['https://m/', 'https://r/', 'https://x1/', 'https://x2/']);
      assertConsistent(env);
    },
  };
});

scenario('a checkup when everything is in order changes nothing', () => {
  const N = floorToMinute(Date.now() + 3 * DAY);
  return {
    storage: {
      snoozedTab_Y: oneOff('https://y/', N),
      recurringSnooze_W: schedule('https://w/', weeklyAt(N), N),
      snoozedTab_W: occurrence('https://w/', N, 'recurringSnooze_W'),
    },
    alarms: [{ name: 'snoozedTab_Y', scheduledTime: N }, { name: 'snoozedTab_W', scheduledTime: N }, CHECKUP],
    act: (env) => fire.checkup(env),
    check: (env, initial) => {
      assert.deepEqual(env.opened, []);
      assert.deepEqual(env.storage, initial);
      assert.equal(env.writes, 0, 'no storage or alarm writes');
    },
  };
});

test('startup reads storage once, however many schedules there are', async () => {
  const N = floorToMinute(Date.now() + 2 * DAY);
  const storage = {};
  for (let i = 0; i < 400; i++) {
    storage[`recurringSnooze_${i}`] = schedule(`https://s${i}/`, weeklyAt(N), N);
    storage[`snoozedTab_${i}`] = occurrence(`https://s${i}/`, N, `recurringSnooze_${i}`);
  }
  const env = createEnv({ storage }, () => 0);
  fire.startup(env);
  await settle(env);
  assert.equal(env.storageReadsAll, 1);
  assertConsistent(env);

  const writesBefore = env.writes;
  fire.checkup(env);
  await settle(env);
  assert.equal(env.writes, writesBefore, 'the next checkup has nothing to repair');
});

// ---------------------------------------------------------------------------
// failures: a snooze is never silently lost, and every schedule recovers
// ---------------------------------------------------------------------------

/**
 * Codex's case, and every variation of it: a daily snooze goes off on "Wednesday" and its
 * wake-up is interrupted at some step (the service worker stops, or one write fails). Chrome is
 * then quit before the next checkup, and reopened after "Thursday's" time. Thursday must
 * open (once), and the schedule must move on to Friday, whichever step it was interrupted at,
 * and whether Chrome kept its alarms or not.
 */
test('a recurring wake-up interrupted at any step never loses the next occurrence', async () => {
  const T = floorToMinute(Date.now());
  const everyDay = { type: 'WEEKLY', days: Array(7).fill(true), time: hhmm(T) };
  const start = () => ({
    storage: {
      recurringSnooze_R: schedule('https://r/', everyDay, T),
      snoozedTab_O: occurrence('https://r/', T, 'recurringSnooze_R'),
    },
    alarms: [{ name: 'snoozedTab_O', scheduledTime: T }, CHECKUP],
  });

  // how many calls and writes an uninterrupted wake-up makes
  const clean = createEnv(start(), () => 0);
  fire.alarm(clean, 'snoozedTab_O');
  await settle(clean);
  assert.deepEqual(openedUrls(clean), ['https://r/']);
  assert.ok(clean.calls >= 5 && clean.writeAttempts >= 3, 'expected a multi-step wake-up');

  const interruptions = [
    ...Array.from({ length: clean.calls + 1 }, (_, k) => ({ crashAfter: k })),
    ...Array.from({ length: clean.writeAttempts }, (_, k) => ({ failWriteAt: k + 1 })),
  ];
  for (const interruption of interruptions) {
    for (const keepAlarms of [true, false]) {
      for (let seed = 1; seed <= 3; seed++) {
        const label = `${JSON.stringify(interruption)}, ${keepAlarms ? 'alarms kept' : 'alarms lost'}, seed ${seed}`;
        const wednesday = createEnv({ ...start(), ...interruption }, seededRandom(seed));
        fire.alarm(wednesday, 'snoozedTab_O');
        await settle(wednesday);
        assert.ok(wednesday.opened.length <= 1, `${label}: Wednesday opened more than once`);

        // whatever was stored at the moment of the interruption: the schedule's time is
        // always matched by an occurrence (it's never moved on without it)
        const { recurringSnooze_R: r, ...rest } = wednesday.storage;
        assert.ok(Object.values(rest).some((o) => o.reopenAt === r.nextOccurrence), `${label}: schedule saved without its occurrence`);

        const thursday = restartChrome(wednesday, { advanceMs: DAY + 3600e3, keepAlarms, random: seededRandom(seed) });
        await settle(thursday);
        assert.deepEqual(openedUrls(thursday), ['https://r/'], `${label}: Thursday's reminder should open once`);
        assert.equal(thursday.storage.recurringSnooze_R.nextOccurrence, plusDays(T, 2), `${label}: should move on to Friday`);
        assertConsistent(thursday);
      }
    }
  }
});

scenario('no browser window open (Mac): snoozes reopen in a new window', () => {
  const T = floorToMinute(Date.now());
  return {
    windows: 0,
    storage: {
      snoozedTab_X: oneOff('https://x/', T),
      recurringSnooze_R: schedule('https://r/', weeklyAt(T), T),
      snoozedTab_O: occurrence('https://r/', T, 'recurringSnooze_R'),
    },
    alarms: [{ name: 'snoozedTab_X', scheduledTime: T }, { name: 'snoozedTab_O', scheduledTime: T }, CHECKUP],
    act: (env) => { fire.alarm(env, 'snoozedTab_X'); fire.alarm(env, 'snoozedTab_O'); },
    check: (env) => {
      assert.deepEqual(openedUrls(env), ['https://r/', 'https://x/']);
      assert.ok(env.opened.some((o) => o.via === 'window'));
      assertConsistent(env);
    },
  };
});

scenario("a tab that can't be opened is kept and opens at the next checkup", () => {
  const T = floorToMinute(Date.now());
  return {
    openFails: true,
    allowErrors: true,
    storage: {
      snoozedTab_X: oneOff('https://x/', T),
      recurringSnooze_R: schedule('https://r/', weeklyAt(T), T),
      snoozedTab_O: occurrence('https://r/', T, 'recurringSnooze_R'),
    },
    alarms: [{ name: 'snoozedTab_X', scheduledTime: T }, { name: 'snoozedTab_O', scheduledTime: T }, CHECKUP],
    act: async (env) => {
      fire.alarm(env, 'snoozedTab_X');
      fire.alarm(env, 'snoozedTab_O');
      await settle(env);
      assert.deepEqual(env.opened, []);
      assert.ok('snoozedTab_X' in env.storage, 'one-off kept');
      assert.ok('snoozedTab_O' in env.storage, 'recurring occurrence kept');
      env.openFails = false;
      fire.checkup(env);
    },
    check: (env) => {
      assert.deepEqual(openedUrls(env), ['https://r/', 'https://x/']);
      assertConsistent(env);
    },
  };
});

scenario('storage failure while a recurring alarm goes off: tab still opens, schedule recovers at the checkup', () => {
  const T = floorToMinute(Date.now());
  return {
    failOnce: { remove: true },
    allowErrors: true,
    storage: {
      recurringSnooze_R: schedule('https://r/', weeklyAt(T), T),
      snoozedTab_O: occurrence('https://r/', T, 'recurringSnooze_R'),
    },
    alarms: [{ name: 'snoozedTab_O', scheduledTime: T }, CHECKUP],
    act: async (env) => {
      fire.alarm(env, 'snoozedTab_O');
      await settle(env);
      fire.checkup(env);
    },
    check: (env) => {
      assert.deepEqual(openedUrls(env), ['https://r/']);
      assert.equal(env.storage.recurringSnooze_R.nextOccurrence, plusDays(T, 7));
      assertConsistent(env);
    },
  };
});

scenario("storage can't be read when an alarm goes off: the checkup opens it", () => {
  const T = floorToMinute(Date.now());
  return {
    failOnce: { get: true },
    allowErrors: true,
    storage: {
      recurringSnooze_R: schedule('https://r/', weeklyAt(T), T),
      snoozedTab_O: occurrence('https://r/', T, 'recurringSnooze_R'),
    },
    alarms: [{ name: 'snoozedTab_O', scheduledTime: T }, CHECKUP],
    act: async (env) => {
      fire.alarm(env, 'snoozedTab_O');
      await settle(env);
      assert.deepEqual(env.opened, []);
      fire.checkup(env);
    },
    check: (env) => { assert.deepEqual(openedUrls(env), ['https://r/']); assertConsistent(env); },
  };
});

// ---------------------------------------------------------------------------
// Snoozed Tabs page buttons
// ---------------------------------------------------------------------------

scenario('Delete on a recurring snooze during the startup catch-up leaves no trace of it', () => {
  const N = floorToMinute(Date.now() + 2 * DAY);
  const storage = {};
  for (let i = 0; i < 30; i++) {
    storage[`recurringSnooze_${i}`] = schedule(`https://s${i}/`, weeklyAt(N), N);
    storage[`snoozedTab_${i}`] = occurrence(`https://s${i}/`, N, `recurringSnooze_${i}`);
  }
  let delay = 0;
  return {
    storage,
    act: async (env) => {
      delay = (delay + 7) % 40;
      fire.startup(env);
      await sleep(delay);
      const reply = await sendFromPage(env, { action: 'deleteRecurring', id: 'recurringSnooze_7' });
      assert.deepEqual(reply, { ok: true });
    },
    check: (env) => {
      assert.ok(!Object.values(env.storage).some((v) => v.url === 'https://s7/'), 'deleted URL still stored');
      assertConsistent(env);
    },
  };
});

scenario('Delete on a recurring snooze while its alarm goes off leaves no trace of it', () => {
  const T = floorToMinute(Date.now());
  return {
    storage: {
      recurringSnooze_R: schedule('https://r/', weeklyAt(T), T),
      snoozedTab_O: occurrence('https://r/', T, 'recurringSnooze_R'),
    },
    alarms: [{ name: 'snoozedTab_O', scheduledTime: T }, CHECKUP],
    act: async (env) => {
      fire.alarm(env, 'snoozedTab_O');
      await sendFromPage(env, { action: 'deleteRecurring', id: 'recurringSnooze_R' });
    },
    check: (env) => {
      assert.deepEqual(env.storage, {});
      assert.deepEqual([...env.alarms.keys()], ['checkup']);
    },
  };
});

scenario('Wake Now while the same snooze is going off opens it once', () => {
  const T = Date.now();
  return {
    storage: { snoozedTab_X: oneOff('https://x/', T) },
    alarms: [{ name: 'snoozedTab_X', scheduledTime: T }],
    act: async (env) => {
      fire.alarm(env, 'snoozedTab_X');
      assert.deepEqual(await sendFromPage(env, { action: 'wakeOneOff', id: 'snoozedTab_X' }), { ok: true });
    },
    check: (env) => { assert.deepEqual(openedUrls(env), ['https://x/']); assert.deepEqual(env.storage, {}); },
  };
});

scenario('Delete on a one-off snooze removes it and its alarm', () => {
  const N = Date.now() + DAY;
  return {
    storage: { snoozedTab_X: oneOff('https://x/', N), snoozedTab_Y: oneOff('https://y/', N) },
    alarms: [{ name: 'snoozedTab_X', scheduledTime: N }, { name: 'snoozedTab_Y', scheduledTime: N }],
    act: (env) => sendFromPage(env, { action: 'deleteOneOff', id: 'snoozedTab_X' }),
    check: (env) => {
      assert.deepEqual(Object.keys(env.storage), ['snoozedTab_Y']);
      assert.deepEqual([...env.alarms.keys()], ['snoozedTab_Y']);
      assert.deepEqual(env.opened, []);
    },
  };
});

scenario('requests from anything other than the extension itself are ignored', () => {
  const N = Date.now() + DAY;
  return {
    storage: { snoozedTab_X: oneOff('https://x/', N), recurringSnooze_R: schedule('https://r/', weeklyAt(N), N) },
    act: async (env) => {
      assert.equal(await sendFromPage(env, { action: 'deleteOneOff', id: 'snoozedTab_X' }, 'some-other-extension'), undefined);
      assert.equal(await sendFromPage(env, { action: 'deleteRecurring', id: 'recurringSnooze_R' }, 'some-other-extension'), undefined);
      assert.equal(await sendFromPage(env, { action: 'toString', id: 'snoozedTab_X' }), undefined);
    },
    check: (env, initial) => { assert.deepEqual(env.storage, initial); assert.equal(env.writes, 0); },
  };
});

test('unsupported entries cannot wake and remain available for deletion', async () => {
  const now = Date.now();
  const storage = {
    snoozedTab_1: oneOff('file:///private/notes', now - MIN),
    snoozedTab_2: oneOff('https://someone@example.org/', now - MIN),
    snoozedTab_3: oneOff('about:blank', now - MIN),
    recurringSnooze_4: schedule('invalid', weeklyAt(now), now - MIN),
  };
  const env = createEnv({ storage }, () => 0);
  fire.startup(env);
  await settle(env);
  assert.deepEqual(env.opened, []);
  assert.deepEqual(env.storage, storage);
  assert.equal(require('../src/manifest.json').incognito, 'not_allowed');
});

test('reopen errors omit the saved URL', async () => {
  const url = 'https://example.org/?private=value';
  const env = createEnv({ storage: { snoozedTab_X: oneOff(url, Date.now() - MIN) }, openFails: true }, () => 0);
  fire.startup(env);
  await settle(env);
  assert.deepEqual(env.errors, ['Could not reopen snoozed tab']);
});
