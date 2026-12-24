import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const EXPORT_KEYS = [
    'preset', 'enable-dock', 'enable-topbar', 'enable-spotlight',
    'dock-position', 'dock-autohide', 'dock-icon-size', 'dock-magnification',
    'dock-opacity', 'dock-radius', 'dock-margin', 'dock-padding',
    'dock-spacing', 'show-trash',
    'show-downloads', 'show-apps-button', 'topbar-opacity', 'topbar-height',
    'topbar-floating', 'hide-activities', 'show-logo-menu', 'show-app-name',
    'clock-on-right', 'clock-format', 'battery-percentage',
    'show-modern-status-icons', 'hide-original-indicators',
    'enable-control-center', 'enable-clipboard', 'clipboard-history-limit',
    'enable-system-monitor', 'system-monitor-label', 'enable-media-control', 'enable-input-source', 'enable-mac-calendar',
    'spotlight-shortcut', 'spotlight-width', 'blur-radius', 'animation-speed',
    'window-buttons-left', 'hot-corner', 'dark-mode', 'accent-color',
];

const PRESETS = {
    tahoe: {
        'enable-dock': true, 'enable-topbar': true, 'enable-spotlight': true,
        'dock-position': 'bottom', 'dock-autohide': 'intellihide',
        'dock-icon-size': 48, 'dock-magnification': 150, 'dock-opacity': 55,
        'dock-radius': 20, 'dock-margin': 10, 'dock-padding': 8,
        'dock-spacing': 2, 'show-trash': true,
        'show-downloads': true, 'show-apps-button': true,
        'topbar-opacity': 35, 'topbar-height': 30, 'topbar-floating': false,
        'hide-activities': true, 'show-logo-menu': true, 'show-app-name': true,
        'clock-on-right': true, 'battery-percentage': true,
        'show-modern-status-icons': true, 'hide-original-indicators': true,
        'enable-control-center': true, 'enable-clipboard': true,
        'enable-media-control': true, 'enable-input-source': true, 'enable-mac-calendar': true, 'enable-system-monitor': true, 'system-monitor-label': 'cpu-ram',
        'blur-radius': 36, 'animation-speed': 100,
        'window-buttons-left': true, 'dark-mode': 'system', 'accent-color': 'blue',
    },
    sonoma: {
        'enable-dock': true, 'enable-topbar': true, 'enable-spotlight': true,
        'dock-position': 'bottom', 'dock-autohide': 'intellihide',
        'dock-icon-size': 52, 'dock-magnification': 130, 'dock-opacity': 72,
        'dock-radius': 20, 'dock-margin': 8, 'dock-padding': 9,
        'dock-spacing': 3, 'show-trash': true,
        'show-downloads': true, 'show-apps-button': true,
        'topbar-opacity': 55, 'topbar-height': 30, 'topbar-floating': false,
        'hide-activities': true, 'show-logo-menu': true, 'show-app-name': true,
        'clock-on-right': true, 'battery-percentage': true,
        'show-modern-status-icons': true, 'hide-original-indicators': true,
        'enable-control-center': true, 'enable-clipboard': true,
        'enable-media-control': true, 'enable-input-source': true, 'enable-mac-calendar': true, 'enable-system-monitor': true, 'system-monitor-label': 'cpu-ram',
        'blur-radius': 28, 'animation-speed': 100,
        'window-buttons-left': true, 'dark-mode': 'system', 'accent-color': 'blue',
    },
    minimal: {
        'enable-dock': true, 'enable-topbar': true, 'enable-spotlight': true,
        'dock-position': 'bottom', 'dock-autohide': 'autohide',
        'dock-icon-size': 44, 'dock-magnification': 115, 'dock-opacity': 42,
        'dock-radius': 18, 'dock-margin': 8, 'dock-padding': 6,
        'dock-spacing': 1, 'show-trash': false,
        'show-downloads': false, 'show-apps-button': true,
        'topbar-opacity': 22, 'topbar-height': 28, 'topbar-floating': true,
        'hide-activities': true, 'show-logo-menu': true, 'show-app-name': true,
        'clock-on-right': true, 'battery-percentage': false,
        'show-modern-status-icons': true, 'hide-original-indicators': true,
        'enable-control-center': true, 'enable-clipboard': true,
        'enable-media-control': true, 'enable-input-source': true, 'enable-mac-calendar': true, 'enable-system-monitor': true, 'system-monitor-label': 'cpu-ram',
        'blur-radius': 18, 'animation-speed': 125,
        'window-buttons-left': false, 'dark-mode': 'system', 'accent-color': 'slate',
    },
    default: {
        'enable-dock': false, 'enable-topbar': false, 'enable-spotlight': false,
        'window-buttons-left': false, 'hot-corner': false, 'dark-mode': 'system',
    },
};

export default class MacifyPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        this._settings = this.getSettings();
        window.set_default_size(780, 720);
        window.add(this._presetsPage(window));
        window.add(this._dockPage());
        window.add(this._topBarPage());
        window.add(this._spotlightPage());
        window.add(this._appearancePage());
    }

    _page(title, iconName) {
        return new Adw.PreferencesPage({title, icon_name: iconName});
    }

    _group(page, title, description = null) {
        const group = new Adw.PreferencesGroup({title, description});
        page.add(group);
        return group;
    }

    _switch(group, key, title, subtitle = null) {
        const row = new Adw.SwitchRow({title, subtitle});
        this._settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
        group.add(row);
        return row;
    }

    _spin(group, key, title, lower, upper, step = 1, subtitle = null) {
        // A slider, so dragging updates the desktop in real time.
        const row = new Adw.ActionRow({title, subtitle});
        const adjustment = new Gtk.Adjustment({
            lower,
            upper,
            step_increment: step,
            page_increment: step * 5,
            value: this._settings.get_int(key),
        });
        const scale = new Gtk.Scale({
            adjustment,
            digits: 0,
            draw_value: true,
            width_request: 200,
            valign: Gtk.Align.CENTER,
        });
        this._settings.bind(key, adjustment, 'value', Gio.SettingsBindFlags.DEFAULT);
        row.add_suffix(scale);
        group.add(row);
        return row;
    }

    _combo(group, key, title, options, subtitle = null) {
        const model = new Gtk.StringList();
        for (const [, label] of options)
            model.append(label);
        const row = new Adw.ComboRow({title, subtitle, model});
        const sync = () => {
            const index = options.findIndex(
                ([value]) => value === this._settings.get_string(key));
            row.selected = index >= 0 ? index : 0;
        };
        sync();
        row.connect('notify::selected', () => {
            const option = options[row.selected];
            if (option && this._settings.get_string(key) !== option[0])
                this._settings.set_string(key, option[0]);
        });
        this._settings.connect(`changed::${key}`, sync);
        group.add(row);
        return row;
    }

    _entry(group, key, title) {
        const row = new Adw.EntryRow({title, show_apply_button: true});
        row.set_text(this._settings.get_string(key));
        row.connect('apply', () => this._settings.set_string(key, row.get_text()));
        this._settings.connect(`changed::${key}`, () => {
            if (row.get_text() !== this._settings.get_string(key))
                row.set_text(this._settings.get_string(key));
        });
        group.add(row);
        return row;
    }

    _button(group, title, subtitle, label, callback) {
        const row = new Adw.ActionRow({title, subtitle});
        const button = new Gtk.Button({
            label,
            valign: Gtk.Align.CENTER,
            css_classes: ['suggested-action'],
        });
        button.connect('clicked', callback);
        row.add_suffix(button);
        row.activatable_widget = button;
        group.add(row);
        return row;
    }

    _applyPreset(name) {
        const values = PRESETS[name];
        for (const [key, value] of Object.entries(values)) {
            const type = this._settings.get_value(key).get_type_string();
            this._settings.set_value(key, new GLib.Variant(type, value));
        }
        this._settings.set_string('preset', name);
    }

    _presetsPage(window) {
        const page = this._page('Presets', 'view-grid-symbolic');
        const presets = this._group(page, 'Macify Presets',
            'এক click-এ পুরো desktop-এর style বদলে ফেলুন। পরে প্রতিটা অংশ আলাদাভাবে customize করা যাবে।');
        this._button(presets, 'Tahoe Glass',
            'Floating glass Dock, transparent TopBar ও Spotlight',
            'Apply', () => this._applyPreset('tahoe'));
        this._button(presets, 'Sonoma Classic',
            'আগের macOS-এর মতো একটু বেশি solid Dock ও TopBar',
            'Apply', () => this._applyPreset('sonoma'));
        this._button(presets, 'Minimal',
            'ছোট Dock, হালকা TopBar, কম distraction',
            'Apply', () => this._applyPreset('minimal'));
        this._button(presets, 'GNOME Default',
            'সব Macify module বন্ধ করে আগের GNOME look-এ ফিরুন',
            'Apply', () => this._applyPreset('default'));

        const modules = this._group(page, 'Modules');
        this._switch(modules, 'enable-dock', 'Dock');
        this._switch(modules, 'enable-topbar', 'TopBar');
        this._switch(modules, 'enable-spotlight', 'Spotlight');

        const backup = this._group(page, 'Settings Backup');
        this._button(backup, 'Export Settings', 'JSON file-এ সব Macify setting রাখুন',
            'Export', () => this._exportSettings(window));
        this._button(backup, 'Import Settings', 'আগে export করা JSON file থেকে setting ফেরান',
            'Import', () => this._importSettings(window));

        const note = this._group(page, 'Conflict Note',
            'Dash to Dock, Blur my Shell বা Just Perfection চালু থাকলে Dock/TopBar নিয়ে conflict হতে পারে। Macify ব্যবহারের সময় সেগুলো off রাখুন।');
        note.add(new Adw.ActionRow({
            title: 'GNOME Shell 48',
            subtitle: 'এই V1 GNOME 48.7-এর জন্য তৈরি।',
        }));
        return page;
    }

    _dockPage() {
        const page = this._page('Dock', 'view-app-grid-symbolic');
        const layout = this._group(page, 'Layout');
        this._combo(layout, 'dock-position', 'Position', [
            ['bottom', 'Bottom'], ['left', 'Left'], ['right', 'Right'],
        ]);
        this._combo(layout, 'dock-autohide', 'Visibility', [
            ['always', 'Always Visible'],
            ['autohide', 'Auto-hide'],
            ['intellihide', 'Intellihide'],
        ], 'Intellihide-এ window Dock ঢাকলেই Dock লুকাবে।');
        this._spin(layout, 'dock-icon-size', 'Icon Size', 32, 72);
        this._spin(layout, 'dock-magnification', 'Magnification (%)', 100, 180, 5);
        this._spin(layout, 'dock-margin', 'Screen Margin', 0, 32);
        this._spin(layout, 'dock-padding', 'Dock Padding (px)', 0, 24, 1,
            'Icon-এর চারপাশের ফাঁকা জায়গা। Reference Mac look-এর জন্য 6–8 ভালো।');
        this._spin(layout, 'dock-spacing', 'Icon Spacing (px)', 0, 20, 1,
            'Icon-এর মাঝের বাড়তি ফাঁক। Reference Mac look-এর জন্য 0–2 ভালো।');

        const style = this._group(page, 'Glass Style');
        this._spin(style, 'dock-opacity', 'Opacity (%)', 0, 100, 5);
        this._spin(style, 'dock-radius', 'Corner Radius', 0, 40);

        const items = this._group(page, 'Items');
        this._switch(items, 'show-downloads', 'Downloads Folder');
        this._switch(items, 'show-trash', 'Trash');
        this._switch(items, 'show-apps-button', 'Applications Button');
        const info = this._group(page, 'Dock Items',
            'Favorite app GNOME-এর favorite তালিকা থেকে আসে। Dock icon-এ right-click করে Keep in Dock বা Remove from Dock করা যাবে।');
        info.add(new Adw.ActionRow({
            title: 'Running Apps',
            subtitle: 'চলমান app separator-এর পরে dot indicatorসহ দেখাবে।',
        }));
        return page;
    }

    _topBarPage() {
        const page = this._page('TopBar', 'computer-symbolic');
        const style = this._group(page, 'Style');
        this._spin(style, 'topbar-opacity', 'Opacity (%)', 0, 100, 5);
        this._spin(style, 'topbar-height', 'Height', 28, 48);
        this._switch(style, 'topbar-floating', 'Floating TopBar',
            'চারপাশে margin ও rounded corner থাকবে।');

        const items = this._group(page, 'Items');
        this._switch(items, 'show-logo-menu', 'Logo Menu');
        this._switch(items, 'show-app-name', 'Active App Name');
        this._switch(items, 'hide-activities', 'Hide Activities');
        this._switch(items, 'clock-on-right', 'Clock on Right');
        this._switch(items, 'battery-percentage', 'Battery Percentage');
        this._entry(items, 'clock-format', 'Clock Format');

        const status = this._group(page, 'Modern Status Icons & Control Center',
            'ডান পাশে Macify-র নিজের পরিষ্কার icon set: Clipboard, Wi-Fi, Bluetooth, Sound, Battery, Control Center, Search — তারপর clock।');
        this._switch(status, 'show-modern-status-icons',
            'Modern Status Icons',
            'বন্ধ করলে Macify-র icon যাবে আর আসল GNOME indicator ফিরে আসবে।');
        this._switch(status, 'hide-original-indicators',
            'Hide Original Indicators',
            'আসল GNOME/extension icon লুকানো থাকবে (keyboard layout-সহ)। বন্ধ করলে বা Macify disable করলে সব আগের মতো ফিরে আসবে।');
        this._switch(status, 'enable-control-center', 'Control Center',
            'Sound, brightness, Wi-Fi, Bluetooth, Dark Style, Night Light, Focus ও power action এক glass popover-এ।');

        const media = this._group(page, 'Media Control',
            'TopBar-এ media button; click করলে চলমান গান/ভিডিওর control।');
        this._switch(media, 'enable-media-control', 'Media Control');

        const input = this._group(page, 'Input Source',
            'TopBar-এ চলতি keyboard layout (EN/BN); click করে বদলানো যায়।');
        this._switch(input, 'enable-input-source', 'Input Source');

        const calendar = this._group(page, 'Calendar',
            'ঘড়িতে left click করলে Mac-style calendar, right click করলে notification panel।');
        this._switch(calendar, 'enable-mac-calendar', 'Mac Calendar');

        const monitor = this._group(page, 'System Monitor',
            'TopBar-এ live CPU/RAM button; click করলে CPU graph, Memory, Disk, Network, temperature আর top process-এর ছোট popup।');
        this._switch(monitor, 'enable-system-monitor', 'System Monitor');
        this._combo(monitor, 'system-monitor-label', 'Button Label', [
            ['cpu-ram', 'CPU + RAM %'],
            ['cpu', 'CPU % only'],
            ['icon', 'Icon only'],
        ]);

        const clipboard = this._group(page, 'Clipboard (Text Only)',
            'শুধু text save হয় — image বা file কখনোই save হয় না। History থাকে ~/.local/share/macify/clipboard-history.json ফাইলে, শুধু এই PC-তেই।');
        this._switch(clipboard, 'enable-clipboard', 'Clipboard History');
        this._spin(clipboard, 'clipboard-history-limit', 'History Limit', 10, 200, 5,
            'Pin করা item এই limit-এর বাইরে থাকবে।');
        this._button(clipboard, 'Clear Clipboard History',
            'সব save করা text মুছে ফেলুন', 'Clear', () => {
                try {
                    Gio.File.new_for_path(GLib.build_filenamev([
                        GLib.get_user_data_dir(), 'macify',
                        'clipboard-history.json',
                    ])).delete(null);
                } catch (_e) {
                    // No history file yet.
                }
                this._settings.set_int('clipboard-clear-request',
                    this._settings.get_int('clipboard-clear-request') + 1);
            });
        const info = this._group(page, 'Clock Format Example',
            '%a %b %-d  %-I:%M %p  →  Tue Apr 1  9:41 AM');
        info.add(new Adw.ActionRow({
            title: 'Global Menu',
            subtitle: 'বেশিরভাগ GNOME app আসল File/Edit menu বাইরে দেয় না, তাই active app-এর নাম ও basic menu দেখানো হয়।',
        }));
        return page;
    }

    _spotlightPage() {
        const page = this._page('Spotlight', 'system-search-symbolic');
        const group = this._group(page, 'Spotlight Search',
            'App, file, settings, action ও calculator search এক জায়গায়।');
        this._spin(group, 'spotlight-width', 'Width', 480, 900, 10);
        const shortcut = new Adw.EntryRow({
            title: 'Shortcut',
            show_apply_button: true,
        });
        shortcut.set_text(this._settings.get_strv('spotlight-shortcut')[0] || '');
        shortcut.connect('apply', () => {
            const value = shortcut.get_text().trim();
            if (value)
                this._settings.set_strv('spotlight-shortcut', [value]);
        });
        group.add(shortcut);
        const info = this._group(page, 'Examples',
            '<Super>space, <Ctrl>space বা <Alt>space ব্যবহার করা যায়। Shortcut বদলানোর পর extension একবার off/on করলে নিশ্চিতভাবে নতুন shortcut চালু হবে।');
        info.add(new Adw.ActionRow({
            title: 'Calculator',
            subtitle: 'যেমন 125*8+40 লিখলে result আসবে; Enter চাপলে result copy হবে।',
        }));
        return page;
    }

    _appearancePage() {
        const page = this._page('Appearance', 'preferences-desktop-appearance-symbolic');
        const glass = this._group(page, 'Glass & Animation');
        this._spin(glass, 'blur-radius', 'Blur Radius', 0, 80, 2,
            'বেশি blur সুন্দর হলেও দুর্বল GPU-তে performance কমতে পারে।');
        this._spin(glass, 'animation-speed', 'Animation Speed (%)', 50, 200, 5);

        const system = this._group(page, 'System Appearance');
        this._combo(system, 'dark-mode', 'Color Scheme', [
            ['system', 'System'], ['light', 'Light'], ['dark', 'Dark'],
        ]);
        this._combo(system, 'accent-color', 'Accent Color', [
            ['blue', 'Blue'], ['teal', 'Teal'], ['green', 'Green'],
            ['yellow', 'Yellow'], ['orange', 'Orange'], ['red', 'Red'],
            ['pink', 'Pink'], ['purple', 'Purple'], ['slate', 'Slate'],
        ]);
        this._switch(system, 'window-buttons-left', 'Window Buttons on Left',
            'Close, minimize ও maximize বাম পাশে যাবে। লাল-হলুদ-সবুজ রং GTK theme ছাড়া extension একা দিতে পারে না।');
        this._switch(system, 'hot-corner', 'Top-left Hot Corner',
            'উপরের বাম কোণে কিছুক্ষণ mouse রাখলে overview খুলবে।');
        return page;
    }

    _exportSettings(window) {
        const data = {};
        for (const key of EXPORT_KEYS)
            data[key] = this._settings.get_value(key).deep_unpack();
        const dialog = new Gtk.FileDialog({
            title: 'Export Macify Settings',
            initial_name: 'macify-settings.json',
        });
        dialog.save(window, null, (_dialog, result) => {
            try {
                const file = dialog.save_finish(result);
                if (file) {
                    file.replace_contents(
                        new TextEncoder().encode(JSON.stringify(data, null, 2)),
                        null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
                }
            } catch (e) {
                if (!e.matches(Gtk.DialogError, Gtk.DialogError.DISMISSED))
                    log(`Macify: export failed: ${e.message}`);
            }
        });
    }

    _importSettings(window) {
        const dialog = new Gtk.FileDialog({title: 'Import Macify Settings'});
        dialog.open(window, null, (_dialog, result) => {
            try {
                const file = dialog.open_finish(result);
                if (!file)
                    return;
                const [, contents] = file.load_contents(null);
                const data = JSON.parse(new TextDecoder().decode(contents));
                for (const key of EXPORT_KEYS) {
                    if (!(key in data))
                        continue;
                    const type = this._settings.get_value(key).get_type_string();
                    this._settings.set_value(key, new GLib.Variant(type, data[key]));
                }
            } catch (e) {
                if (!e.matches(Gtk.DialogError, Gtk.DialogError.DISMISSED))
                    log(`Macify: import failed: ${e.message}`);
            }
        });
    }
}
