# Macify

A macOS-style GNOME Shell extension: floating Dock, slim menu bar, Spotlight search, Control Center, media control, calendar, system monitor, and a built-in text-only clipboard history — all in one extension.

**Current version:** 1.1 (metadata version 18)
**Supported shell:** GNOME Shell 48

> Macify একটাই extension-এ Mac-এর মতো Dock, TopBar/menu bar, Spotlight, Control Center আর text-only clipboard দেয়। Settings-এর অনেক জায়গায় বাংলা ব্যাখ্যাও আছে।

## Features

### Dock
- Floating frosted-glass Dock (bottom, left, or right) with smooth magnification and lift on hover
- Favorite and running apps, running indicators, Downloads, Trash, and Applications
- Autohide and intellihide, right-click menus, scroll to switch workspaces, middle-click for a new window
- Drag icons to reorder them permanently; drag a running app left of the separator to pin it there
- One dot under the icon for each open window (up to five), so multi-window apps are easy to spot
- Press and hold an app icon for about a second to see previews of all its open windows and jump to one
- Adjustable icon size, magnification, padding, icon spacing, corner radius, screen margin, and background opacity — down to an almost invisible glass at opacity 0
- The Dock resizes itself when settings or items change and shrinks icons to fit the screen instead of overflowing

### Menu bar (TopBar)
- Slim translucent menu bar with a logo menu, the active app name in bold, and File / Edit / View / Go / Window / Help menus
- Menu items perform real actions: new window/tab, close, quit, cut/copy/paste and other edit shortcuts sent to the focused app, full screen, zoom, common places (Home, Downloads, Documents…), and the active app's window list
- Modern bundled status icons (clipboard, system monitor, media, input source, Wi-Fi, Bluetooth, sound, battery, Control Center, search) with the date and time at the far right in Mac format, e.g. `Wed Dec 23  4:39 PM`
- Clicking the clock opens a Mac-style calendar with live time and a month view; right-click opens GNOME notifications
- The input source indicator shows the current keyboard layout and switches it on click
- Original GNOME/extension indicators can be hidden reversibly; disabling Macify or turning the setting off restores them

### Control Center
- Wi-Fi, Bluetooth, Dark Style, Night Light, Focus (Do Not Disturb), and Lock tiles
- Sound slider with mute, brightness slider (when a backlight is present), and Power Mode (when power-profiles-daemon is available)
- Lock, Sleep, Restart, Shut Down, Log Out, plus System Settings and Macify Settings shortcuts
- Controls that are unavailable on the machine are hidden or disabled rather than shown as dead buttons

### Media control and System Monitor
- A media button with cover art, track title, seek bar and previous/play/next controls; multiple players can be switched from the popup
- A System Monitor button with a live CPU/RAM label and a popup showing a CPU/RAM graph, memory, disk, network rates, temperature (when a sensor exists), uptime and the top processes, read directly from `/proc` and `/sys`

### Spotlight
- `Super + Space` opens app, file, settings, and action search with a built-in calculator
- Arrow keys and Enter work as expected; the shortcut can be changed in Macify Settings

### Clipboard (text only)
- Searchable history of copied **text** (50 items by default, configurable), with pin, per-item delete, Clear, and Pause/Resume; pinned items survive Clear
- Clicking an item pastes it straight into the previously focused window (Ctrl+Shift+V in terminals), like Clipboard Indicator
- **Images and files are never saved** — only plain text is read
- History is stored locally at `~/.local/share/macify/clipboard-history.json` and never leaves your computer; it can be cleared from the popover or from Settings

### Presets and settings
- Tahoe Glass, Sonoma Classic, Minimal, and GNOME Default presets
- Blur, opacity, radius, animation speed, dark/light mode, and accent color controls with realtime preview
- Settings export/import as JSON

## Installation

### From a release zip

```bash
gnome-extensions install --force ~/Downloads/macify@hassan.shell-extension.zip
```

On Wayland, log out and back in, then enable it:

```bash
gnome-extensions enable macify@hassan
gnome-extensions prefs macify@hassan
```

### From source

```bash
git clone https://github.com/ashassans/Macify.git
mkdir -p ~/.local/share/gnome-shell/extensions/macify@hassan
cp -r Macify/* ~/.local/share/gnome-shell/extensions/macify@hassan/
glib-compile-schemas ~/.local/share/gnome-shell/extensions/macify@hassan/schemas/
```

Then log out and back in (Wayland) and enable the extension:

```bash
gnome-extensions enable macify@hassan
gnome-extensions prefs macify@hassan
```

To build an installable zip yourself from a checkout:

```bash
cd Macify
zip -r macify@hassan.shell-extension.zip . -x '.git/*' '*.zip'
gnome-extensions install --force macify@hassan.shell-extension.zip
```

## Notes and conflicts

- Turn off **Dash to Dock**, **Blur my Shell**, and **Just Perfection** while using Macify; they manage the same Dock/panel areas and will conflict.
- On many Bangladeshi setups `Super + Space` switches the Bangla/English keyboard layout. If Spotlight does not open, change its shortcut in Macify Settings (for example to `<Alt>space`) and toggle the extension off and on.
- GNOME apps do not expose a macOS-style global menu bar, so Macify's File/Edit/View/Go/Window/Help menus provide the closest real actions (window/app actions and standard edit shortcuts) instead of each app's own menus.
- Window buttons can be moved to the left, but red/yellow/green traffic-light colors need a separate GTK theme; an extension alone cannot recolor every app's buttons.
- Heavy blur can slow animations on weaker GPUs. Lower Blur Radius (or set it to 0) in Settings if needed.

## Troubleshooting

Disable the extension:

```bash
gnome-extensions disable macify@hassan
```

Look for errors:

```bash
journalctl --user -b -o cat | grep -i macify
```

Remove it completely:

```bash
gnome-extensions disable macify@hassan
gnome-extensions uninstall macify@hassan
```

Disabling Macify restores the window-button layout, battery percentage, color scheme, accent color, and original panel indicators.
