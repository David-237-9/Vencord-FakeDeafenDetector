import * as DataStore from "@api/DataStore";
import { definePluginSettings } from "@api/Settings";
import definePlugin, { OptionType } from "@utils/types";
import { showNotification } from "@api/Notifications";
import { Button } from "@components/Button";
import { Alerts, React, SelectedChannelStore, UserStore, VoiceStateStore } from "@webpack/common";

import { checkForUpdates } from "./updateChecker";

const PLUGIN_NAME_SPACED = "Fake Deafen Detector";
const PLUGIN_NAME_NO_SPACES = "FakeDeafenDetector";
const BADGE_ATTR = "data-fake-deafen-detector-badge";
const DATASTORE_KEY = "FakeDeafenDetector_detectedUsers";
const LEAVE_COOLDOWN_MS = 3000;
const VOICE_ACTIVITY_GRACE_MS = 1500;

/** CUSTOMIZE **/
const EMOJI_LISTENING = "👂";
const EMOJI_WARNING = "⚠️";
const EMOJI_STORED = "❗";
/** ********* **/

interface UserVoiceData {
    userId: string;
    notUndeafened: boolean;
    hasRtt: boolean;
    deafenedVoiceActivity: boolean;
    oldDetection: boolean;
}

interface VoiceState {
    userId: string;
    channelId?: string | null;
    selfDeaf?: boolean;
}

interface BadgeInfo {
    emoji: string;
    title: string;
}

const settings = definePluginSettings({
    checkForUpdates: {
        type: OptionType.BOOLEAN,
        description: "Check for updates to the plugin on startup.",
        default: true,
    },
    showActiveEmoji: {
        type: OptionType.BOOLEAN,
        description: `Show the ${EMOJI_LISTENING} emoji when a user is currently fake deafened`,
        default: true,
        onChange: () => scheduleBadgeUpdate()
    },
    showOldDetectionEmoji: {
        type: OptionType.BOOLEAN,
        description: `Show the ${EMOJI_WARNING} emoji when a user was detected earlier in the current call`,
        default: true,
        onChange: () => scheduleBadgeUpdate()
    },
    showStoredDetectionEmoji: {
        type: OptionType.BOOLEAN,
        description: `Show the ${EMOJI_STORED} emoji when a user was detected fake deafened in a previous call`,
        default: true,
        onChange: () => scheduleBadgeUpdate()
    },
    clearStoredUsers: {
        type: OptionType.COMPONENT,
        description: "Delete all stored users detected as fake deafened in previous calls.",
        component: ClearStoredUsersButton,
    }
});

export const voiceUsers: UserVoiceData[] = [];
export const recentlyLeftUserIds: string[] = [];

const recentlyLeftTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingVoiceActivityTimers = new Map<string, ReturnType<typeof setTimeout>>();
const storedDetectedUserIds = new Set<string>();

let currentChannelId: string | null = null;
let observer: MutationObserver | null = null;
let rafId: number | null = null;
let storageLoadedPromise: Promise<void> | null = null;
let storageVersion = 0;
let storageOpQueue: Promise<unknown> = Promise.resolve();

function ClearStoredUsersButton() {
    const [count, setCount] = React.useState<number>(storedDetectedUserIds.size);
    const [clearing, setClearing] = React.useState(false);

    React.useEffect(() => {
        let active = true;
        loadStoredDetections().then(() => {
            if (active) setCount(storedDetectedUserIds.size);
        });
        return () => {
            active = false;
        };
    }, []);

    const handleConfirmClear = async () => {
        setClearing(true);
        try {
            await clearStoredUsers();
            setCount(storedDetectedUserIds.size);
            showNotification({
                title: PLUGIN_NAME_SPACED,
                body: "Cleared all stored fake deafen detections.",
            });
        } catch {
            showNotification({
                title: PLUGIN_NAME_SPACED,
                body: "Failed to clear stored detections. Check console for details.",
            });
        } finally {
            setClearing(false);
        }
    };

    const handleClick = () => {
        Alerts.show({
            title: "Clear Stored Users?",
            body: `This will permanently delete ${count} stored user${count === 1 ? "" : "s"} detected in previous calls.`,
            confirmText: "Delete All",
            cancelText: "Cancel",
            onConfirm: handleConfirmClear,
        });
    };

    return React.createElement(
        Button,
        {
            variant: "dangerPrimary",
            size: "small",
            disabled: clearing || count === 0,
            onClick: handleClick,
        },
        clearing ? "Clearing..." : `Clear Stored Users (${count})`
    );
}

function clearPendingVoiceActivity(userId: string) {
    const id = String(userId);
    const timer = pendingVoiceActivityTimers.get(id);
    if (timer) {
        clearTimeout(timer);
        pendingVoiceActivityTimers.delete(id);
    }
}

function clearAllPendingVoiceActivity() {
    for (const timer of pendingVoiceActivityTimers.values()) {
        clearTimeout(timer);
    }
    pendingVoiceActivityTimers.clear();
}

function isUserIgnored(userId?: string | null, full: boolean = true): boolean {
    if (!userId) return false;
    const id = String(userId);
    const myId = UserStore.getCurrentUser()?.id;

    // Ignore self, bot accounts and users who recently left the channel (if full check is requested)
    return Boolean(id === myId || UserStore.getUser(id)?.bot || (full && recentlyLeftUserIds.includes(id)));
}

function markUserRecentlyLeft(userId: string) {
    const id = String(userId);

    if (!recentlyLeftUserIds.includes(id)) {
        recentlyLeftUserIds.push(id);
    }

    const existingTimer = recentlyLeftTimers.get(id);
    if (existingTimer) {
        clearTimeout(existingTimer);
    }

    const timer = setTimeout(() => {
        recentlyLeftTimers.delete(id);

        const idx = recentlyLeftUserIds.indexOf(id);
        if (idx !== -1) {
            recentlyLeftUserIds.splice(idx, 1);
        }

        // If the user rejoined during the 3s cooldown and is still in the channel, start tracking them now
        if (currentChannelId) {
            const states = VoiceStateStore.getVoiceStatesForChannel(currentChannelId) ?? {};
            const currentState = (Object.values(states) as VoiceState[]).find(
                s => String(s?.userId) === id
            );
            if (currentState && upsertVoiceUser(currentState)) {
                scheduleBadgeUpdate();
            }
        }
    }, LEAVE_COOLDOWN_MS);

    recentlyLeftTimers.set(id, timer);
}

function clearRecentlyLeftUsers() {
    for (const timer of recentlyLeftTimers.values()) {
        clearTimeout(timer);
    }
    recentlyLeftTimers.clear();
    recentlyLeftUserIds.length = 0;
}

function loadStoredDetections(): Promise<void> {
    if (!storageLoadedPromise) {
        const version = storageVersion;
        storageLoadedPromise = DataStore.get<string[]>(DATASTORE_KEY)
            .then(saved => {
                if (version !== storageVersion) return;
                if (Array.isArray(saved)) {
                    let changed = false;
                    for (const id of saved) {
                        if (typeof id === "string" && !storedDetectedUserIds.has(id)) {
                            storedDetectedUserIds.add(id);
                            changed = true;
                        }
                    }
                    if (changed) scheduleBadgeUpdate();
                }
            })
            .catch(err => {
                console.error(`[${PLUGIN_NAME_NO_SPACES}] Failed to load stored detections:`, err);
            });
    }
    return storageLoadedPromise;
}

function persistDetectedUserId(userId: string) {
    const id = String(userId);
    if (!id || isUserIgnored(id) || storedDetectedUserIds.has(id)) return;
    storedDetectedUserIds.add(id);

    const version = storageVersion;
    storageOpQueue = storageOpQueue
        .catch(() => undefined)
        .then(async () => {
            await loadStoredDetections();
            if (version !== storageVersion) return;
            await DataStore.set(DATASTORE_KEY, Array.from(storedDetectedUserIds));
        })
        .catch(err => {
            console.error(`[${PLUGIN_NAME_NO_SPACES}] Failed to save detection:`, err);
        });
}

export async function clearStoredUsers(): Promise<void> {
    storageVersion++;
    storedDetectedUserIds.clear();
    storageLoadedPromise = Promise.resolve();
    scheduleBadgeUpdate();

    const op = storageOpQueue
        .catch(() => undefined)
        .then(() => DataStore.del(DATASTORE_KEY));
    storageOpQueue = op;

    try {
        await op;
    } catch (err) {
        console.error(`[${PLUGIN_NAME_NO_SPACES}] Failed to clear stored detections:`, err);
        throw err;
    }
}

function isUndeafened(state: VoiceState): boolean {
    return !state.selfDeaf;
}

function hasWarningCondition(entry: UserVoiceData): boolean {
    return (!entry.notUndeafened && entry.hasRtt) || entry.deafenedVoiceActivity;
}

function upsertVoiceUser(state: VoiceState, assumeUndeafened = false): boolean {
    const userId = String(state.userId);
    if (isUserIgnored(userId)) return false;

    const undeafened = isUndeafened(state);
    const existing = voiceUsers.find(u => u.userId === userId);

    if (!existing) {
        voiceUsers.push({
            userId,
            notUndeafened: assumeUndeafened || undeafened,
            hasRtt: false,
            deafenedVoiceActivity: false,
            oldDetection: false
        });
        return true;
    }

    let changed = false;

    if ((assumeUndeafened || undeafened) && !existing.notUndeafened) {
        existing.notUndeafened = true;
        changed = true;
    }

    if (undeafened) {
        clearPendingVoiceActivity(userId);

        if (existing.deafenedVoiceActivity) {
            existing.deafenedVoiceActivity = false;
            changed = true;
        }
    }

    return changed;
}

function removeVoiceUser(userId: string): boolean {
    const id = String(userId);
    clearPendingVoiceActivity(id);

    const index = voiceUsers.findIndex(u => u.userId === id);
    if (index !== -1) {
        voiceUsers.splice(index, 1);
        markUserRecentlyLeft(id);
        return true;
    }
    return false;
}

function syncCurrentChannel(channelId: string | null) {
    currentChannelId = channelId;
    voiceUsers.length = 0;
    clearAllPendingVoiceActivity();

    if (channelId) {
        const states = VoiceStateStore.getVoiceStatesForChannel(channelId) ?? {};
        for (const state of Object.values(states) as VoiceState[]) {
            if (state?.userId) {
                upsertVoiceUser(state, true);
            }
        }
    }

    scheduleBadgeUpdate();
}

function findUserIdFromElement(el: Element): string | null {
    const fiberKey = Object.keys(el).find(k => k.startsWith("__reactFiber$"));
    if (!fiberKey) return null;

    let fiber = (el as any)[fiberKey];
    for (let i = 0; i < 25 && fiber; i++) {
        const props = fiber.memoizedProps;
        if (props) {
            if (typeof props.user?.id === "string") {
                return props.user.id;
            }
            if (typeof props.participant?.user?.id === "string") {
                return props.participant.user.id;
            }
            if (typeof props.participant?.id === "string") {
                return props.participant.id;
            }
            if (typeof props.voiceState?.userId === "string") {
                return props.voiceState.userId;
            }
            if (typeof props.userId === "string") {
                return props.userId;
            }
        }
        fiber = fiber.return;
    }

    return null;
}

function getBadgeInfo(userId: string | null): BadgeInfo | null {
    if (!userId) return null;

    const id = String(userId);
    if (isUserIgnored(id, false)) return null;

    const entry = voiceUsers.find(u => u.userId === id);
    if (!entry) return null;

    if (hasWarningCondition(entry)) {
        return settings.store.showActiveEmoji
            ? {
                emoji: EMOJI_LISTENING,
                title: "Deafened since joining with fake deafen detected",
            }
            : null;
    }

    if (entry.oldDetection) {
        return settings.store.showOldDetectionEmoji
            ? {
                emoji: EMOJI_WARNING,
                title: "Previously detected with fake deafen in current call",
            }
            : null;
    }

    if (storedDetectedUserIds.has(id)) {
        return settings.store.showStoredDetectionEmoji
            ? {
                emoji: EMOJI_STORED,
                title: "Previously detected with fake deafen in a past call",
            }
            : null;
    }

    return null;
}

function syncBadge(nameEl: Element, badgeInfo: BadgeInfo | null) {
    const existing = nameEl.querySelector(`:scope > [${BADGE_ATTR}="true"]`) as HTMLSpanElement | null;

    if (badgeInfo) {
        if (!existing) {
            const badge = document.createElement("span");
            badge.setAttribute(BADGE_ATTR, "true");
            badge.textContent = badgeInfo.emoji;
            badge.title = badgeInfo.title;
            badge.style.marginRight = "4px";
            badge.style.flexShrink = "0";
            badge.style.display = "inline-block";
            badge.style.fontSize = "13px";
            badge.style.lineHeight = "1";
            nameEl.insertAdjacentElement("afterbegin", badge);
        } else {
            if (existing.textContent !== badgeInfo.emoji) {
                existing.textContent = badgeInfo.emoji;
            }
            if (existing.title !== badgeInfo.title) {
                existing.title = badgeInfo.title;
            }
        }
    } else if (existing) {
        existing.remove();
    }
}

function updateBadges() {
    rafId = null;

    // Voice channel sidebar user list
    const voiceRows = document.querySelectorAll('[class*="voiceUser_"]');
    for (const row of voiceRows) {
        if (row.parentElement?.closest('[class*="voiceUser_"]')) continue;
        const nameEl = row.querySelector('[class*="username_"]');
        if (!nameEl) continue;

        const userId = findUserIdFromElement(nameEl) ?? findUserIdFromElement(row);
        syncBadge(nameEl, getBadgeInfo(userId));
    }

    // Call grid tiles (servers and DMs)
    const overlayTitles = document.querySelectorAll('[class*="overlayTitle_"], [class*="experimentOverlayTitle_"]');
    for (const titleBox of overlayTitles) {
        const nameEl = titleBox.querySelector('[class*="overlayTitleText_"]');
        if (!nameEl) continue;

        const userId = findUserIdFromElement(nameEl) ?? findUserIdFromElement(titleBox);
        syncBadge(nameEl, getBadgeInfo(userId));
    }
}

function scheduleBadgeUpdate() {
    if (rafId !== null) return;
    rafId = requestAnimationFrame(updateBadges);
}

function clearAllBadges() {
    document.querySelectorAll(`[${BADGE_ATTR}="true"]`).forEach(el => el.remove());
}

function onFakeDeafenDetection(userId: string, type: "rtt" | "voiceActivity") {
    const id = String(userId);
    if (!id || isUserIgnored(id)) return;

    const entry = voiceUsers.find(u => u.userId === id);
    if (!entry) return;

    let changed = false;

    if (type === "rtt") {
        if (!entry.hasRtt) {
            entry.hasRtt = true;
            changed = true;
        }
    } else if (type === "voiceActivity") {
        if (!entry.deafenedVoiceActivity) {
            entry.deafenedVoiceActivity = true;
            changed = true;
        }
    }

    if (hasWarningCondition(entry)) {
        if (!entry.oldDetection) {
            entry.oldDetection = true;
            changed = true;
        }

        persistDetectedUserId(id);
    }

    if (changed) {
        scheduleBadgeUpdate();
    }
}

function onDeafenedVoiceActivity(userId: string) {
    if (!currentChannelId) return;

    const id = String(userId);
    if (isUserIgnored(id)) return;

    const states = VoiceStateStore.getVoiceStatesForChannel(currentChannelId) ?? {};
    const state = (Object.values(states) as VoiceState[]).find(
        s => String(s.userId) === id
    );

    // Only schedule if the user's current voice state says they are deafened
    if (!state || !state.selfDeaf) return;

    // Avoid resetting the timer if a check is already pending
    if (pendingVoiceActivityTimers.has(id)) return;

    const timer = setTimeout(() => {
        pendingVoiceActivityTimers.delete(id);

        if (!currentChannelId || isUserIgnored(id)) return;

        // Re-verify the user is still in the channel and still deafened after the grace period
        const latestStates = VoiceStateStore.getVoiceStatesForChannel(currentChannelId) ?? {};
        const latestState = (Object.values(latestStates) as VoiceState[]).find(s => String(s.userId) === id);

        if (!latestState || !latestState.selfDeaf) return;

        const entry = voiceUsers.find(u => u.userId === id);
        if (!entry) return;

        entry.notUndeafened = false;
        onFakeDeafenDetection(id, "voiceActivity");
    }, VOICE_ACTIVITY_GRACE_MS);

    pendingVoiceActivityTimers.set(id, timer);
}

export default definePlugin({
    name: PLUGIN_NAME_NO_SPACES,
    description: "Detects users who are fake deafened in voice channels and shows an emoji next to their name." +
        ` Emoji meanings: ${EMOJI_LISTENING} = currently fake deafened` +
        `, ${EMOJI_WARNING} = previously detected in current call, ${EMOJI_STORED} = previously detected in a past call`,
    authors: [{ name: "Legend", id: 1n }],
    settings,

    start() {
        if (settings.store.checkForUpdates) {
            checkForUpdates(PLUGIN_NAME_SPACED);
        }

        loadStoredDetections();
        syncCurrentChannel(SelectedChannelStore.getVoiceChannelId() ?? null);

        observer = new MutationObserver(() => {
            scheduleBadgeUpdate();
        });
        observer.observe(document.body, { childList: true, subtree: true });
        scheduleBadgeUpdate();
    },

    stop() {
        observer?.disconnect();
        observer = null;
        if (rafId !== null) {
            cancelAnimationFrame(rafId);
            rafId = null;
        }
        clearAllBadges();
        clearRecentlyLeftUsers();
        clearAllPendingVoiceActivity();
        currentChannelId = null;
        voiceUsers.length = 0;
        storageVersion++;
        storedDetectedUserIds.clear();
        storageLoadedPromise = null;
    },

    flux: {
        SPEAKING({ userId, speakingFlags }: { userId: string; speakingFlags: number; }) {
            // Bit 1 (value 1) = normal voice; ignore 0 (stopped speaking), soundshare-only (2) and priority (4) flags
            if ((speakingFlags & 1) === 0) {
                // clearPendingVoiceActivity(userId); // This would prevent catching small bursts of voice activity
                return;
            }

            onDeafenedVoiceActivity(String(userId));
        },
        VOICE_STATE_UPDATES({ voiceStates }: { voiceStates: VoiceState[]; }) {
            if (!Array.isArray(voiceStates)) return;

            const myId = UserStore.getCurrentUser()?.id;
            const myUpdate = voiceStates.find(s => s.userId === myId);
            const newChannelId = myUpdate
                ? (myUpdate.channelId ?? null)
                : (SelectedChannelStore.getVoiceChannelId() ?? null);

            if (newChannelId !== currentChannelId) {
                syncCurrentChannel(newChannelId);

                if (currentChannelId) {
                    let changed = false;
                    for (const state of voiceStates) {
                        if (state.channelId === currentChannelId) {
                            changed = upsertVoiceUser(state, true) || changed;
                        }
                    }
                    if (changed) scheduleBadgeUpdate();
                }
                return;
            }

            if (!currentChannelId) return;

            let changed = false;
            for (const state of voiceStates) {
                if (state.channelId === currentChannelId) {
                    changed = upsertVoiceUser(state) || changed;
                } else {
                    changed = removeVoiceUser(state.userId) || changed;
                }
            }

            if (changed) scheduleBadgeUpdate();
        },

        MEDIA_ENGINE_CONNECTION_STATS(event: any) {
            const entries = Array.isArray(event.connectionStats) ? event.connectionStats : [];

            for (const entry of entries) {
                const stats = entry?.stats ?? entry;
                const transport = stats?.transport;
                if (!transport) continue;

                // Other users' RTT from Transport (receiverReports)
                const reports = Array.isArray(transport.receiverReports)
                    ? transport.receiverReports
                    : [];

                for (const report of reports) {
                    const userId = report?.id ?? report?.userId;
                    const rtt = report?.rtt ?? report?.roundTripTime ?? report?.ping;
                    if (!userId || typeof rtt !== "number") continue;
                    if (isUserIgnored(String(userId))) continue;

                    onFakeDeafenDetection(String(userId), "rtt");
                }
            }
        }
    }
});
