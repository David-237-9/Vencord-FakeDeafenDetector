# AutoDeleteMessages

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

1. Pull this repository into `src/userplugins/`.
2. Quit Discord, rebuild Vencord and inject the new build into your client.
3. Enable **FakeDeafenDetector** in Vencord's plugin settings and configure the desired options.

## Notes

- The plugin can only detect fake deafened users before they become undeafened and if they joined the voice chat after you. Once a user is undeafened, the plugin will not be able to detect if they were fake deafened or not.
- The plugin can only detect fake deafened users if they are in the same voice channel as you and someone (you or another user) speaks.
