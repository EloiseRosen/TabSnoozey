import { canReopen } from '../../snoozeUrl';
import React, { useEffect, useState } from 'react';
import OneOffCard from './components/OneOffCard';
import RecurringCard from './components/RecurringCard';
import { RecurringConfig } from './formatting';
import tabSnoozeyIcon from '../../assets/img/icon-128.png';
import Footer from './components/Footer';
import './Options.css';

interface SnoozedTab {
  id: string; // "snoozedTab_[UUID]"
  url: string;
  title: string; // from tab title for nice display on Options page
  reopenAt: number;
  recurringId?: string; // links to a RecurringSnooze
}

interface RecurringSnooze {
  id: string; // "recurringSnooze_[UUID]"
  url: string;
  title: string;
  config: RecurringConfig;
  nextOccurrence: number;
}

/**
 * Main Options page (shows all sleeping tabs).
 *
 * Loads all snooze entries (one‑off and recurring) from chrome.storage.local,
 * sort them chronologically, and keep the lists in sync.
 * Renders 2 sections:
 *     1. Recurring schedules — (a collection of <RecurringCard/>s).
 *     2. One‑off snoozes — (a collecion of <OneOffCard/>s).
 * Includes functionality to wake now (open the tab immediately) or delete
 * the snooze.
 */
const Options: React.FC = () => {
  const [sleepingTabsList, setSleepingTabsList] = useState<SnoozedTab[]>([]);
  const [recurringSnoozesList, setRecurringSnoozesList] = useState<RecurringSnooze[]>([]);

  /**
   * Get list of  snoozes from storage, sort, update state with it
   */
  async function refreshSnoozeLists() {
    try {
      const allItems = await chrome.storage.local.get(null); // null to get all keys

      const recurring: RecurringSnooze[] = [];
      const oneOff:     SnoozedTab[]     = [];

      Object.entries(allItems).forEach(([k, v]: any) => {
        if (k.startsWith('recurringSnooze_')) {
          recurring.push({ ...v, id: k });
        } else if (k.startsWith('snoozedTab_') && !v.recurringId) {
          oneOff.push({ ...v, id: k });
        }
      });

      recurring.sort((a, b) => a.nextOccurrence - b.nextOccurrence);
      oneOff.sort((a, b) => a.reopenAt - b.reopenAt);

      setRecurringSnoozesList(recurring);
      setSleepingTabsList(oneOff);
    } catch (error) {
      console.error('error loading snoozes:', error);
    }
  }

  /**
   * On component mount, get the list of snoozed tabs from storage.
   */
  useEffect(() => {
    refreshSnoozeLists()
  }, []);

  /**
   * When something changes the snoozed tabs, the sleeping tabs page should remain up to date.
   */
  useEffect(() => {
    function onChange(
      _: { [key: string]: chrome.storage.StorageChange },
      areaName: string
    ) {
      if (areaName === 'local') {
        refreshSnoozeLists()
      }
    }
    chrome.storage.onChanged.addListener(onChange);
    return () => {
      chrome.storage.onChanged.removeListener(onChange);
    };
  }, []);

  /**
   * Ask the background service worker to wake or delete a snooze. It makes every change
   * to existing snoozes, one at a time, so these buttons can't collide with an alarm
   * going off or the startup catch-up (which could otherwise, e.g., restore a deleted
   * recurring snooze).
   */
  async function requestChange(action: 'wakeOneOff' | 'deleteOneOff' | 'deleteRecurring', id: string) {
    try {
      const response = await chrome.runtime.sendMessage({ action, id });
      if (!response || !response.ok) {
        console.error(`${action} failed for`, id);
      }
    } catch (error) {
      console.error(`error requesting ${action}:`, error);
    }
    refreshSnoozeLists();
  }

  /**
   * Delete a recurring snooze, along with its pending occurrence and alarm.
   */
  function handleDeleteRecurring(id: string) {
    return requestChange('deleteRecurring', id);
  }

  /**
   * Wake up a tab immediately: open it and remove the snooze.
   */
  function handleWakeNowOneOff(id: string) {
    return requestChange('wakeOneOff', id);
  }

  /**
   * Delete a non-recurring snoozed tab.
   */
  function handleDeleteOneOff(id: string) {
    return requestChange('deleteOneOff', id);
  }

  /**
   * Open URL immediately without altering storage, for "wake now" functionality in recurring schedules.
   */
  async function handleOpenRecurring(url: string) {
    if (!canReopen(url)) return;
    try {
      await chrome.tabs.create({ url });
    } catch {
      console.error('Could not open recurring tab');
    }
  }


  return (
    <div className="sleeping-tabs-container">
      <h1 className="page-heading">
        <img src={tabSnoozeyIcon} alt="Tab Snoozey icon" />
        Snoozed Tabs
      </h1>

      <h1 className="section-heading recurring">recurring</h1>


      <ul className="recurring-schedules-list">
        {recurringSnoozesList.length > 0 ? (
          recurringSnoozesList.map(schedule => (
            <RecurringCard
              key={schedule.id}
              {...schedule}
              onWakeNow={handleOpenRecurring}
              onDelete={handleDeleteRecurring}
            />
          ))
        ) : (
          <p className="no-snoozes-message">No recurring snoozes</p>
        )}
      </ul>



      <h1 className="section-heading one-off">non-recurring</h1>
      <ul>
        {sleepingTabsList.length > 0 ? (
          sleepingTabsList.map(tab => (
            <OneOffCard
              key={tab.id}
              {...tab}
              onWakeNow={handleWakeNowOneOff}
              onDelete={handleDeleteOneOff}
            />
          ))
        ) : (
          <p className="no-snoozes-message">No non-recurring snoozes</p>
        )}
      </ul>
      <Footer />
    </div>
  );
};

export default Options;
