import * as DataStore from "@api/DataStore";
import { definePluginSettings } from "@api/Settings";
import definePlugin, { OptionType } from "@utils/types";
import { SelectedChannelStore, UserStore, VoiceStateStore } from "@webpack/common";

import { checkForUpdates } from "./updateChecker";

const PLUGIN_NAME_SPACED = "Fake Deafen Detector";
const PLUGIN_NAME_NO_SPACES = "FakeDeafenDetector";
const BADGE_ATTR = "data-fake-deafen-detector-badge";
const DATASTORE_KEY = "FakeDeafenDetector_detectedUsers";
const LEAVE_COOLDOWN_MS = 3000;

/** CUSTOMIZE **/
const EMOJI_LISTENING = "👂";
const EMOJI_WARNING = "⚠️";
const EMOJI_STORED = "❗";
/** ********* **/

interface UserVoiceData {
    username: string;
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
    }
});

export const voiceUsers: UserVoiceData[] = [];
export const recentlyLeftUserIds: string[] = [];

const recentlyLeftTimers = new Map<string, ReturnType<typeof setTimeout>>();
const userIdByUsername = new Map<string, string>();
const storedDetectedUserIds = new Set<string>();

let currentChannelId: string | null = null;
let observer: MutationObserver | null = null;
let rafId: number | null = null;
let storageLoadedPromise: Promise<void> | null = null;

function isUserIgnored(userId?: string | null): boolean {
    if (!userId) return false;
    const id = String(userId);

    // Ignore bot accounts and users who recently left the channel
    return Boolean(UserStore.getUser(id)?.bot || recentlyLeftUserIds.includes(id));
}

function isUsernameIgnored(username: string): boolean {
    const mappedId = userIdByUsername.get(username);
    if (mappedId && isUserIgnored(mappedId)) return true;
    return recentlyLeftUserIds.some(id => getUsername(id) === username);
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
        storageLoadedPromise = DataStore.get<string[]>(DATASTORE_KEY)
            .then(saved => {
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
    if (!userId || isUserIgnored(userId) || storedDetectedUserIds.has(userId)) return;
    storedDetectedUserIds.add(userId);

    loadStoredDetections()
        .then(() => DataStore.set(DATASTORE_KEY, Array.from(storedDetectedUserIds)))
        .catch(err => {
            console.error(`[${PLUGIN_NAME_NO_SPACES}] Failed to save detection:`, err);
        });
}

function getUsername(userId: string): string {
    return UserStore.getUser(String(userId))?.username ?? String(userId);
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

    const username = getUsername(userId);
    userIdByUsername.set(username, userId);

    const undeafened = isUndeafened(state);
    const existing = voiceUsers.find(u => u.username === username);

    if (!existing) {
        voiceUsers.push({
            username,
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

    if (undeafened && existing.deafenedVoiceActivity) {
        existing.deafenedVoiceActivity = false;
        changed = true;
    }

    return changed;
}

function removeVoiceUser(userId: string): boolean {
    const id = String(userId);
    const username = getUsername(id);
    userIdByUsername.delete(username);

    const index = voiceUsers.findIndex(u => u.username === username);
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
    userIdByUsername.clear();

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

function findUserFromElement(el: Element): { id?: string; username?: string; } | null {
    const fiberKey = Object.keys(el).find(k => k.startsWith("__reactFiber$"));
    if (!fiberKey) return null;

    let fiber = (el as any)[fiberKey];
    for (let i = 0; i < 25 && fiber; i++) {
        const props = fiber.memoizedProps;
        if (props) {
            if (props.user?.username || props.user?.id) {
                return props.user;
            }
            if (props.participant?.user?.username || props.participant?.user?.id) {
                return props.participant.user;
            }
            if (typeof props.participant?.id === "string") {
                const u = UserStore.getUser(props.participant.id);
                if (u) return u;
            }
            if (typeof props.voiceState?.userId === "string") {
                return UserStore.getUser(props.voiceState.userId) ?? { id: props.voiceState.userId };
            }
            if (typeof props.userId === "string") {
                return UserStore.getUser(props.userId) ?? { id: props.userId };
            }
        }
        fiber = fiber.return;
    }

    return null;
}

function getBadgeInfo(user: { id?: string; username?: string; } | null): BadgeInfo | null {
    if (!user) return null;

    const id = user.id ? String(user.id) : null;
    if (isUserIgnored(id)) return null;

    const username = user.username ?? (id ? UserStore.getUser(id)?.username : undefined) ?? id;
    if (!username || isUsernameIgnored(username)) return null;

    const entry = voiceUsers.find(u => u.username === username || (id && u.username === id));
    if (!entry) return null;

    const resolvedId = id ?? userIdByUsername.get(entry.username);
    if (isUserIgnored(resolvedId)) return null;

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

    const myId = UserStore.getCurrentUser()?.id;

    if (resolvedId && resolvedId !== myId && storedDetectedUserIds.has(resolvedId)) {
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

        const user = findUserFromElement(nameEl) ?? findUserFromElement(row);
        syncBadge(nameEl, getBadgeInfo(user));
    }

    // Call grid tiles (servers and DMs)
    const overlayTitles = document.querySelectorAll('[class*="overlayTitle_"], [class*="experimentOverlayTitle_"]');
    for (const titleBox of overlayTitles) {
        const nameEl = titleBox.querySelector('[class*="overlayTitleText_"]');
        if (!nameEl) continue;

        const user = findUserFromElement(nameEl) ?? findUserFromElement(titleBox);
        syncBadge(nameEl, getBadgeInfo(user));
    }
}

function scheduleBadgeUpdate() {
    if (rafId !== null) return;
    rafId = requestAnimationFrame(updateBadges);
}

function clearAllBadges() {
    document.querySelectorAll(`[${BADGE_ATTR}="true"]`).forEach(el => el.remove());
}

function onFakeDeafenDetection(username: string, type: "rtt" | "voiceActivity") {
    if (isUsernameIgnored(username)) return;

    const entry = voiceUsers.find(u => u.username === username);
    if (!entry) return;

    const userId = userIdByUsername.get(entry.username);
    if (!userId || isUserIgnored(userId)) return;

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

        persistDetectedUserId(userId);
    }

    if (changed) {
        scheduleBadgeUpdate();
    }
}

function onDeafenedVoiceActivity(userId: string) {
    if (!currentChannelId) return;

    const states = VoiceStateStore.getVoiceStatesForChannel(currentChannelId) ?? {};
    const state = (Object.values(states) as VoiceState[]).find(
        s => String(s.userId) === String(userId)
    );

    // Only detect activity when the user's current voice state says they are deafened.
    if (!state || !state.selfDeaf) return;

    const username = getUsername(userId);

    const entry = voiceUsers.find(u => u.username === username);
    if (!entry) return;

    // Reuse the existing RTT warning and badge logic.
    entry.notUndeafened = false;
    onFakeDeafenDetection(username, "voiceActivity");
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
        currentChannelId = null;
        voiceUsers.length = 0;
        userIdByUsername.clear();
        storedDetectedUserIds.clear();
        storageLoadedPromise = null;
    },

    flux: {
        SPEAKING({ userId, speakingFlags }: { userId: string; speakingFlags: number; }) {
            // Bit 1 (value 1) = normal voice; ignore 0 (stopped speaking), soundshare-only (2) and priority (4) flags
            if ((speakingFlags & 1) === 0) return;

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

                // Own RTT from Transport
                if (typeof transport.ping === "number" && transport.ping >= 0) {
                    const currentUser = UserStore.getCurrentUser();
                    if (!isUserIgnored(currentUser?.id)) {
                        const me = currentUser?.username ?? "unknown";
                        onFakeDeafenDetection(me, "rtt");
                    }
                }

                // Other users' RTT from Transport (receiverReports)
                const reports = Array.isArray(transport.receiverReports)
                    ? transport.receiverReports
                    : [];

                for (const report of reports) {
                    const userId = report?.id ?? report?.userId;
                    const rtt = report?.rtt ?? report?.roundTripTime ?? report?.ping;
                    if (!userId || typeof rtt !== "number") continue;
                    if (isUserIgnored(String(userId))) continue;

                    const username = UserStore.getUser(String(userId))?.username ?? String(userId);
                    onFakeDeafenDetection(username, "rtt");
                }
            }
        }
    }
});
