import { delay, omit } from "es-toolkit";

import { browser } from "../shared/browser.ts";
import { clampUpdateInterval } from "../shared/intervals.ts";
import { postMessage } from "../shared/messages.ts";
import type { Subscription, SubscriptionId } from "../shared/types.ts";
import {
  errorResult,
  HTTPError,
  numberKeys,
  successResult,
  toPlainRuleset,
} from "../shared/utilities.ts";
import { domainsToRuleset } from "./domains.ts";
import { loadFromRawStorage, modifyInRawStorage } from "./raw-storage.ts";

export const UPDATE_ALL_ALARM_NAME = "update-all-subscriptions";

// Chrome stops the service worker when a `fetch()` response takes more than 30
// seconds to arrive, so save what has been downloaded well before that
const SAVE_DEADLINE_IN_MILLISECONDS = 10 * 1000;

const updating = new Set<SubscriptionId>();

async function download({
  url,
  type,
}: Subscription): Promise<Partial<Subscription>> {
  try {
    const response = await fetch(url);
    if (!response.ok) {
      throw new HTTPError(response.status, response.statusText);
    }
    const source = await response.text();
    return {
      ruleset: toPlainRuleset(
        type === "domains" ? domainsToRuleset(source) : source,
      ),
      blacklist: source,
      updateResult: successResult(),
    };
  } catch (e: unknown) {
    return {
      updateResult: errorResult(
        e instanceof Error ? e.message : "Unknown error",
      ),
    };
  }
}

async function saveDownloaded(
  downloaded: ReadonlyMap<SubscriptionId, Partial<Subscription>>,
): Promise<void> {
  if (!downloaded.size) {
    return;
  }
  await modifyInRawStorage(["subscriptions"], ({ subscriptions }) => {
    const newSubscriptions = { ...subscriptions };
    for (const [id, items] of downloaded) {
      if (subscriptions[id]) {
        newSubscriptions[id] = {
          ...omit(subscriptions[id], ["compiledRules"]),
          ...items,
        };
      }
    }
    return { subscriptions: newSubscriptions };
  });
  for (const id of downloaded.keys()) {
    postMessage("subscription-updated", id);
  }
}

export async function update(...ids: SubscriptionId[]): Promise<void> {
  const locked = new Set(ids.filter((id) => !updating.has(id)));
  for (const id of locked) {
    updating.add(id);
  }
  const unlock = (id: SubscriptionId) => {
    if (locked.delete(id)) {
      updating.delete(id);
    }
  };
  try {
    const { subscriptions } = await loadFromRawStorage(["subscriptions"]);
    const downloaded = new Map<SubscriptionId, Partial<Subscription>>();
    const save = async () => {
      const batch = new Map(downloaded);
      downloaded.clear();
      await saveDownloaded(batch);
      for (const id of batch.keys()) {
        unlock(id);
      }
    };
    let deadlinePassed = false;
    const downloads = [...locked].map(async (id) => {
      const subscription = subscriptions[id];
      if (!subscription || !(subscription.enabled ?? true)) {
        unlock(id);
        return;
      }
      postMessage("subscription-updating", id);
      downloaded.set(id, await download(subscription));
      if (deadlinePassed) {
        await save();
      }
    });

    // Save together where possible: every write sends the old and new values of
    // all subscriptions to every `storage.onChanged` listener
    await Promise.race([
      Promise.all(downloads),
      delay(SAVE_DEADLINE_IN_MILLISECONDS),
    ]);
    deadlinePassed = true;
    await save();
    await Promise.all(downloads);
  } finally {
    for (const id of locked) {
      unlock(id);
    }
  }
}

export async function setupUpdateAllAlarm(): Promise<void> {
  const alarm = await browser.alarms.get(UPDATE_ALL_ALARM_NAME);
  if (alarm && Date.now() < alarm.scheduledTime) {
    return;
  }
  void updateAll();
}

export async function updateAll(): Promise<void> {
  const { subscriptions, updateInterval } = await loadFromRawStorage([
    "subscriptions",
    "updateInterval",
  ]);

  if (!numberKeys(subscriptions).length) {
    await browser.alarms.clear(UPDATE_ALL_ALARM_NAME);
    return;
  }
  // `chrome.alarms.create` returns `Promise` in Chrome >=111.
  void browser.alarms.create(UPDATE_ALL_ALARM_NAME, {
    periodInMinutes: clampUpdateInterval(updateInterval),
  });

  await update(...numberKeys(subscriptions));
}
