# FakeDeafenDetector

FakeDeafenDetector is a plugin for Vencord that detects when a user is fake deafened.

## Settings

| Setting | Description | Default |
| --- | --- | --- |
| `checkForUpdates` | Check for updates to the plugin on startup. | Enabled |
| `showActiveEmoji` | Show the 👂 emoji when a user is currently fake deafened. | Enabled |
| `showOldDetectionEmoji` | Show the ⚠️ emoji when a user was detected fake deafened earlier in the current call. | Enabled |
| `showStoredDetectionEmoji` | Show the ❗ emoji when a user was detected fake deafened in a previous call. | Enabled |

- It is recommended to keep the `checkForUpdates` option enabled.

## Installation

This is a custom plugin for a Vencord build from source.

1. Clone this repository into `src/userplugins`.
2. Quit Discord, rebuild Vencord, and inject the new build into your client.
3. Enable **FakeDeafenDetector** in Vencord's plugin settings and configure the desired options.

## Notes

- The plugin can only detect fake deafened users under certain conditions.
- Badges are displayed next to detected users in both the voice channel user list and call grid tiles.
- After a user is detected, the active `👂` emoji stays until they undeafen or leave the channel, after which it transitions to `⚠️` (same call) or `❗` (future calls) if those options are enabled.

## Tip

- If you have Move Members permission, you can test whether a deafened user is fake deafened:
    1. Move the user to another voice channel.
    2. Move the user back to your channel.
    3. Say something in the voice channel.
    4. Wait about 3 seconds - if the user is fake deafened, the plugin will detect it and show the `👂` emoji next to their name.
