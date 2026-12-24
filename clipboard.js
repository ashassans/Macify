import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {SignalBag, isDark} from './utils.js';

const MAX_TEXT_LENGTH = 20000;

// Built-in text-only clipboard history.
//
// Privacy, by design:
// - Only plain text is ever read (St.Clipboard.get_text). Images, files
//   and rich content are never read or stored; copying an image simply
//   produces no text and is ignored.
// - History lives in one local file,
//   ~/.local/share/macify/clipboard-history.json, never leaves the PC,
//   and can be wiped from the popover or from Macify Settings.
// - Recording can be paused from the popover header.
export class MacifyClipboard {
    constructor(settings, icons) {
        this._settings = settings;
        this._icons = icons;
        this._signals = new SignalBag();
        this._destroyed = false;
        this._items = []; // {text, time, pinned}, newest first
        this._saveSource = 0;
        this._selfSetText = null;
        this._searchText = '';
        this._targetWindow = null;
        this._pasteSource = 0;
        this._virtualKeyboard = null;

        this._historyFile = Gio.File.new_for_path(GLib.build_filenamev([
            GLib.get_user_data_dir(), 'macify', 'clipboard-history.json',
        ]));
        this._loadHistory();

        this.button = new PanelMenu.Button(0.0, 'Clipboard', false);
        this.button.add_style_class_name('macify-status-button');
        this.button.add_child(this._icons.icon(() => 'clipboard'));
        this.button.menu.actor.add_style_class_name('macify-glass-menu');
        this.button.menu.actor.add_style_class_name('macify-clip-menu');
        this._buildMenu();
        // Rebuild before opening so the list is never stale (and never
        // built after the menu has already opened empty).
        this._signals.connect(this.button, 'captured-event', (_actor, event) => {
            const type = event.type();
            if ((type === Clutter.EventType.BUTTON_PRESS ||
                 type === Clutter.EventType.TOUCH_BEGIN) &&
                !this.button.menu.isOpen) {
                this._targetWindow = global.display.focus_window;
                this._searchText = '';
                if (this._searchEntry)
                    this._searchEntry.set_text('');
                this._rebuildList();
                this._refreshHeader();
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._signals.connect(this.button.menu, 'open-state-changed',
            (_menu, open) => {
                if (open && this._searchEntry)
                    this._searchEntry.grab_key_focus();
            });

        // Watch the clipboard selection. owner-changed fires for every
        // copy; we then read text only. If the copy was an image/file,
        // get_text yields nothing and nothing is stored.
        try {
            const selection = global.display.get_selection();
            this._signals.connect(selection, 'owner-changed',
                (_selection, type) => {
                    if (type === Meta.SelectionType.SELECTION_CLIPBOARD)
                        this._captureClipboard();
                });
        } catch (e) {
            log(`Macify: clipboard monitoring unavailable: ${e.message}`);
        }

        // "Clear Clipboard History" in preferences bumps this key.
        this._signals.connect(settings, 'changed::clipboard-clear-request',
            () => this.clearHistory());
        this._signals.connect(settings, 'changed::clipboard-history-limit',
            () => {
                this._trimHistory();
                this._scheduleSave();
                this._rebuildList();
            });
        this.refresh();
    }

    refresh() {
        if (isDark(this._settings))
            this.button.menu.actor.remove_style_class_name('macify-glass-menu-light');
        else
            this.button.menu.actor.add_style_class_name('macify-glass-menu-light');
        this._refreshHeader();
    }

    get _recording() {
        return this._settings.get_boolean('enable-clipboard') &&
            !this._settings.get_boolean('clipboard-paused');
    }

    _captureClipboard() {
        if (this._destroyed || !this._recording)
            return;
        St.Clipboard.get_default().get_text(
            St.ClipboardType.CLIPBOARD,
            (_clipboard, text) => {
                if (this._destroyed || !this._recording)
                    return;
                this._addText(text);
            });
    }

    _addText(text) {
        if (!text || !text.trim())
            return;
        const clipped = text.length > MAX_TEXT_LENGTH
            ? text.slice(0, MAX_TEXT_LENGTH)
            : text;
        const existing = this._items.findIndex(item => item.text === clipped);
        if (existing >= 0) {
            // Dedupe: move to the top, keep the pin. This also covers
            // Macify itself putting a history item back on the clipboard.
            const [item] = this._items.splice(existing, 1);
            item.time = Date.now();
            this._items.unshift(item);
        } else {
            this._items.unshift({text: clipped, time: Date.now(), pinned: false});
        }
        this._selfSetText = null;
        this._trimHistory();
        this._scheduleSave();
        if (!this.button.menu.isOpen)
            this._rebuildList();
    }

    _trimHistory() {
        const limit = Math.max(1, this._settings.get_int('clipboard-history-limit'));
        let unpinned = 0;
        this._items = this._items.filter(item => {
            if (item.pinned)
                return true;
            unpinned++;
            return unpinned <= limit;
        });
    }

    clearHistory() {
        // Pinned items are favorites: Clear never removes them.
        // Delete a pinned item with its own × button instead.
        this._items = this._items.filter(item => item.pinned);
        this._saveHistory();
        this._rebuildList();
    }

    _loadHistory() {
        try {
            const [, contents] = this._historyFile.load_contents(null);
            const data = JSON.parse(new TextDecoder().decode(contents));
            if (Array.isArray(data)) {
                this._items = data
                    .filter(item => item && typeof item.text === 'string' &&
                        item.text.trim())
                    .map(item => ({
                        text: item.text.slice(0, MAX_TEXT_LENGTH),
                        time: Number(item.time) || Date.now(),
                        pinned: !!item.pinned,
                    }));
                this._trimHistory();
            }
        } catch (_e) {
            this._items = [];
        }
    }

    _scheduleSave() {
        if (this._saveSource)
            return;
        this._saveSource = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
            this._saveSource = 0;
            this._saveHistory();
            return GLib.SOURCE_REMOVE;
        });
    }

    _saveHistory() {
        try {
            const dir = this._historyFile.get_parent();
            try {
                dir.make_directory_with_parents(null);
            } catch (_e) {
                // Directory already exists.
            }
            this._historyFile.replace_contents(
                new TextEncoder().encode(JSON.stringify(this._items)),
                null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        } catch (e) {
            log(`Macify: could not save clipboard history: ${e.message}`);
        }
    }

    _buildMenu() {
        const item = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'macify-clip-item',
        });
        const container = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'macify-clip',
            width: 340,
        });

        const header = new St.BoxLayout({style_class: 'macify-clip-header'});
        header.add_child(new St.Label({
            text: 'Clipboard',
            style_class: 'macify-cc-header-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._pauseButton = new St.Button({
            style_class: 'macify-clip-header-button',
            reactive: true,
            track_hover: true,
        });
        this._pauseButton.connect('clicked', () => {
            this._settings.set_boolean('clipboard-paused',
                !this._settings.get_boolean('clipboard-paused'));
            this._refreshHeader();
        });
        header.add_child(this._pauseButton);
        const clearButton = new St.Button({
            label: 'Clear',
            style_class: 'macify-clip-header-button',
            reactive: true,
            track_hover: true,
        });
        clearButton.connect('clicked', () => this.clearHistory());
        header.add_child(clearButton);
        container.add_child(header);

        this._searchEntry = new St.Entry({
            style_class: 'macify-clip-search',
            hint_text: 'Search clipboard…',
            can_focus: true,
            x_expand: true,
        });
        this._searchEntry.clutter_text.connect('text-changed', () => {
            this._searchText = this._searchEntry.get_text().toLowerCase();
            this._rebuildList();
        });
        this._searchEntry.clutter_text.connect('key-press-event',
            (_actor, event) => {
                const symbol = event.get_key_symbol();
                if (symbol === Clutter.KEY_Down && this._firstRow) {
                    this._firstRow.grab_key_focus();
                    return Clutter.EVENT_STOP;
                }
                if (symbol === Clutter.KEY_Escape) {
                    this.button.menu.close();
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
            });
        container.add_child(this._searchEntry);

        this._scroll = new St.ScrollView({
            style_class: 'macify-clip-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            height: 340,
        });
        this._list = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'macify-clip-list',
            x_expand: true,
        });
        this._scroll.add_child(this._list);
        container.add_child(this._scroll);

        container.add_child(new St.Label({
            text: 'Click an item to paste it · Pinned items stay · Text only',
            style_class: 'macify-clip-footer',
        }));

        item.add_child(container);
        this.button.menu.addMenuItem(item);
        this._refreshHeader();
        this._rebuildList();
    }

    _refreshHeader() {
        if (!this._pauseButton)
            return;
        const paused = this._settings.get_boolean('clipboard-paused');
        this._pauseButton.label = paused ? 'Resume' : 'Pause';
        if (paused)
            this._pauseButton.add_style_class_name('macify-clip-paused');
        else
            this._pauseButton.remove_style_class_name('macify-clip-paused');
    }

    _relativeTime(time) {
        const seconds = Math.max(0, Math.round((Date.now() - time) / 1000));
        if (seconds < 60)
            return 'Just now';
        const minutes = Math.round(seconds / 60);
        if (minutes < 60)
            return `${minutes}m ago`;
        const hours = Math.round(minutes / 60);
        if (hours < 24)
            return `${hours}h ago`;
        const days = Math.round(hours / 24);
        return days === 1 ? 'Yesterday' : `${days}d ago`;
    }

    _rebuildList() {
        if (!this._list)
            return;
        this._list.destroy_all_children();
        this._firstRow = null;
        const query = this._searchText.trim();
        const visible = this._items.filter(item =>
            !query || item.text.toLowerCase().includes(query));
        // Pinned first, then newest.
        visible.sort((a, b) =>
            (b.pinned - a.pinned) || (b.time - a.time));

        this._scroll.height = visible.length === 0
            ? 96
            : Math.min(340, visible.length * 62 + 8);
        if (visible.length === 0) {
            this._list.add_child(new St.Label({
                text: this._items.length === 0
                    ? 'Nothing copied yet.\nCopy some text and it will appear here.'
                    : 'No matches.',
                style_class: 'macify-clip-empty',
            }));
            return;
        }

        for (const entry of visible)
            this._list.add_child(this._makeRow(entry));
    }

    _makeRow(entry) {
        const row = new St.BoxLayout({style_class: 'macify-clip-row'});

        const pinButton = new St.Button({
            style_class: 'macify-clip-icon-button',
            reactive: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({
                icon_name: entry.pinned
                    ? 'starred-symbolic'
                    : 'non-starred-symbolic',
                icon_size: 14,
            }),
        });
        pinButton.connect('clicked', () => {
            entry.pinned = !entry.pinned;
            this._trimHistory();
            this._saveHistory();
            this._rebuildList();
        });
        row.add_child(pinButton);

        const preview = entry.text.trim().split('\n').slice(0, 3).join('\n');
        const textBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'macify-clip-text-box',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const previewLabel = new St.Label({
            text: preview,
            style_class: 'macify-clip-preview',
        });
        previewLabel.clutter_text.ellipsize = 3; // Pango.EllipsizeMode.END
        previewLabel.clutter_text.line_wrap = true;
        textBox.add_child(previewLabel);
        textBox.add_child(new St.Label({
            text: `${this._relativeTime(entry.time)} · ${entry.text.length} chars`,
            style_class: 'macify-clip-meta',
        }));

        const copyButton = new St.Button({
            style_class: 'macify-clip-copy-button',
            child: textBox,
            x_expand: true,
            reactive: true,
            track_hover: true,
            can_focus: true,
        });
        copyButton.connect('clicked', () => this._pasteEntry(entry));
        row.add_child(copyButton);

        const deleteButton = new St.Button({
            style_class: 'macify-clip-icon-button',
            reactive: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({
                icon_name: 'window-close-symbolic',
                icon_size: 14,
            }),
        });
        deleteButton.connect('clicked', () => {
            this._items = this._items.filter(item => item !== entry);
            this._scheduleSave();
            this._rebuildList();
        });
        row.add_child(deleteButton);

        if (!this._firstRow)
            this._firstRow = copyButton;
        return row;
    }

    _pasteEntry(entry) {
        this._selfSetText = entry.text;
        St.Clipboard.get_default().set_text(
            St.ClipboardType.CLIPBOARD, entry.text);
        // Move to top right away (pin kept); the owner-changed capture
        // that follows will dedupe against this same entry.
        this._addText(entry.text);
        const target = this._targetWindow;
        this.button.menu.close();
        if (!target)
            return;
        // Wait for the menu grab to release and focus to return to the
        // window, then send the paste shortcut into it — the same
        // click-to-paste behavior as Clipboard Indicator.
        if (this._pasteSource)
            GLib.source_remove(this._pasteSource);
        this._pasteSource = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 180, () => {
            this._pasteSource = 0;
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            try {
                target.activate(global.get_current_time());
            } catch (_e) {
                return GLib.SOURCE_REMOVE;
            }
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 90, () => {
                if (!this._destroyed)
                    this._sendPasteShortcut(target);
                return GLib.SOURCE_REMOVE;
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    _sendPasteShortcut(target) {
        try {
            const seat = Clutter.get_default_backend().get_default_seat();
            if (!this._virtualKeyboard) {
                this._virtualKeyboard = seat.create_virtual_device(
                    Clutter.InputDeviceType.KEYBOARD_DEVICE);
            }
            const device = this._virtualKeyboard;
            const wmClass = (target.get_wm_class() || '').toLowerCase();
            const isTerminal = /terminal|console|ptyxis|kitty|alacritty|foot|wezterm|tilix|konsole/.test(wmClass);
            const base = GLib.get_monotonic_time();
            let t = base;
            const press = keyval => {
                device.notify_keyval(t, keyval, Clutter.KeyState.PRESSED);
                t += 1000;
            };
            const release = keyval => {
                device.notify_keyval(t, keyval, Clutter.KeyState.RELEASED);
                t += 1000;
            };
            press(Clutter.KEY_Control_L);
            if (isTerminal)
                press(Clutter.KEY_Shift_L);
            press(Clutter.KEY_v);
            release(Clutter.KEY_v);
            if (isTerminal)
                release(Clutter.KEY_Shift_L);
            release(Clutter.KEY_Control_L);
        } catch (e) {
            log(`Macify: could not paste from clipboard: ${e.message}`);
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._pasteSource)
            GLib.source_remove(this._pasteSource);
        this._signals.disconnectAll();
        if (this._saveSource) {
            GLib.source_remove(this._saveSource);
            this._saveSource = 0;
            this._saveHistory();
        }
        this.button.destroy();
    }
}
