import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {MacifyDock} from './dock.js';
import {MacifySpotlight} from './spotlight.js';
import {MacifyTopBar} from './topbar.js';
import {SignalBag} from './utils.js';

export default class MacifyExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._signals = new SignalBag();
        this._enabled = true;
        this._refreshSource = 0;
        this._dock = null;
        this._topbar = null;
        this._spotlight = null;
        this._hotCorner = null;
        this._hotCornerSource = 0;
        this._keybindingActive = false;

        this._interfaceSettings = new Gio.Settings({
            schema_id: 'org.gnome.desktop.interface',
        });
        this._wmSettings = new Gio.Settings({
            schema_id: 'org.gnome.desktop.wm.preferences',
        });
        this._captureOriginalSettings();
        this._signals.connect(this._settings, 'changed', () => this._queueRefresh());
        this._applySystemSettings();
        this._refreshModules();
    }

    disable() {
        this._enabled = false;
        if (this._refreshSource) {
            GLib.source_remove(this._refreshSource);
            this._refreshSource = 0;
        }
        this._signals.disconnectAll();
        this._removeKeybinding();
        this._destroyHotCorner();
        if (this._dock) {
            this._dock.destroy();
            this._dock = null;
        }
        if (this._topbar) {
            this._topbar.destroy();
            this._topbar = null;
        }
        if (this._spotlight) {
            this._spotlight.destroy();
            this._spotlight = null;
        }
        this._restoreSystemSettings();
        this._settings = null;
        this._interfaceSettings = null;
        this._wmSettings = null;
    }

    _queueRefresh() {
        if (!this._enabled || this._refreshSource)
            return;
        this._refreshSource = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            this._refreshSource = 0;
            if (this._enabled) {
                this._applySystemSettings();
                this._refreshModules();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _refreshModules() {
        const openPreferences = () => this.openPreferences();
        try {
            this._refreshDock();
        } catch (e) {
            log(`Macify: Dock failed: ${e.message}`);
        }
        try {
            this._refreshTopBar(openPreferences);
        } catch (e) {
            log(`Macify: TopBar failed: ${e.message}`);
        }
        try {
            this._refreshSpotlight(openPreferences);
        } catch (e) {
            log(`Macify: Spotlight failed: ${e.message}`);
        }
        if (this._settings.get_boolean('hot-corner'))
            this._createHotCorner();
        else
            this._destroyHotCorner();
    }

    _refreshDock() {
        if (this._settings.get_boolean('enable-dock')) {
            if (!this._dock)
                this._dock = new MacifyDock(this._settings);
            else
                this._dock.refresh();
        } else if (this._dock) {
            this._dock.destroy();
            this._dock = null;
        }

    }

    _refreshTopBar(openPreferences) {
        if (this._settings.get_boolean('enable-topbar')) {
            if (!this._topbar) {
                this._topbar = new MacifyTopBar(
                    this._settings, openPreferences, this.path,
                    () => {
                        if (this._spotlight)
                            this._spotlight.toggle();
                    });
            }
            else
                this._topbar.refresh();
        } else if (this._topbar) {
            this._topbar.destroy();
            this._topbar = null;
        }

    }

    _refreshSpotlight(openPreferences) {
        if (this._settings.get_boolean('enable-spotlight')) {
            if (!this._spotlight) {
                this._spotlight = new MacifySpotlight(
                    this._settings, openPreferences);
                this._addKeybinding();
            } else {
                this._spotlight.refresh();
            }
        } else {
            this._removeKeybinding();
            if (this._spotlight) {
                this._spotlight.destroy();
                this._spotlight = null;
            }
        }

    }

    _addKeybinding() {
        if (this._keybindingActive)
            return;
        Main.wm.addKeybinding(
            'spotlight-shortcut',
            this._settings,
            Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
            () => {
                if (this._spotlight)
                    this._spotlight.toggle();
            });
        this._keybindingActive = true;
    }

    _removeKeybinding() {
        if (!this._keybindingActive)
            return;
        Main.wm.removeKeybinding('spotlight-shortcut');
        this._keybindingActive = false;
    }

    _createHotCorner() {
        if (this._hotCorner)
            return;
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        this._hotCorner = new St.Widget({
            reactive: true,
            track_hover: true,
            width: 3,
            height: 3,
        });
        this._hotCorner.set_position(monitor.x, monitor.y);
        Main.layoutManager.addChrome(this._hotCorner, {
            affectsStruts: false,
            trackFullscreen: false,
        });
        this._hotCorner.connect('notify::hover', () => {
            if (this._hotCornerSource) {
                GLib.source_remove(this._hotCornerSource);
                this._hotCornerSource = 0;
            }
            if (this._hotCorner.hover) {
                this._hotCornerSource = GLib.timeout_add(
                    GLib.PRIORITY_DEFAULT, 420, () => {
                        this._hotCornerSource = 0;
                        if (this._enabled && this._hotCorner && this._hotCorner.hover)
                            Main.overview.toggle();
                        return GLib.SOURCE_REMOVE;
                    });
            }
        });
    }

    _destroyHotCorner() {
        if (this._hotCornerSource) {
            GLib.source_remove(this._hotCornerSource);
            this._hotCornerSource = 0;
        }
        if (this._hotCorner) {
            Main.layoutManager.removeChrome(this._hotCorner);
            this._hotCorner.destroy();
            this._hotCorner = null;
        }
    }

    _captureOriginalSettings() {
        if (!this._settings.get_string('original-button-layout')) {
            this._settings.set_string(
                'original-button-layout',
                this._wmSettings.get_string('button-layout'));
        }
        if (!this._settings.get_string('original-battery-percentage')) {
            this._settings.set_string(
                'original-battery-percentage',
                String(this._interfaceSettings.get_boolean(
                    'show-battery-percentage')));
        }
        if (!this._settings.get_string('original-color-scheme')) {
            this._settings.set_string(
                'original-color-scheme',
                this._interfaceSettings.get_string('color-scheme'));
        }
        if (!this._settings.get_string('original-accent-color') &&
            this._interfaceSettings.settings_schema.has_key('accent-color')) {
            this._settings.set_string(
                'original-accent-color',
                this._interfaceSettings.get_string('accent-color'));
        }
    }

    _applySystemSettings() {
        if (this._settings.get_boolean('window-buttons-left')) {
            this._wmSettings.set_string(
                'button-layout', 'close,minimize,maximize:appmenu');
        } else {
            const original = this._settings.get_string('original-button-layout');
            if (original)
                this._wmSettings.set_string('button-layout', original);
        }

        this._interfaceSettings.set_boolean(
            'show-battery-percentage',
            this._settings.get_boolean('battery-percentage'));

        const darkMode = this._settings.get_string('dark-mode');
        if (darkMode === 'dark')
            this._interfaceSettings.set_string('color-scheme', 'prefer-dark');
        else if (darkMode === 'light')
            this._interfaceSettings.set_string('color-scheme', 'prefer-light');
        else {
            const original = this._settings.get_string('original-color-scheme');
            if (original)
                this._interfaceSettings.set_string('color-scheme', original);
        }

        if (this._interfaceSettings.settings_schema.has_key('accent-color')) {
            this._interfaceSettings.set_string(
                'accent-color', this._settings.get_string('accent-color'));
        }
    }

    _restoreSystemSettings() {
        const buttonLayout = this._settings.get_string('original-button-layout');
        if (buttonLayout)
            this._wmSettings.set_string('button-layout', buttonLayout);

        const battery = this._settings.get_string('original-battery-percentage');
        if (battery)
            this._interfaceSettings.set_boolean(
                'show-battery-percentage', battery === 'true');

        const colorScheme = this._settings.get_string('original-color-scheme');
        if (colorScheme)
            this._interfaceSettings.set_string('color-scheme', colorScheme);

        const accent = this._settings.get_string('original-accent-color');
        if (accent && this._interfaceSettings.settings_schema.has_key('accent-color'))
            this._interfaceSettings.set_string('accent-color', accent);

        this._settings.set_string('original-button-layout', '');
        this._settings.set_string('original-battery-percentage', '');
        this._settings.set_string('original-color-scheme', '');
        this._settings.set_string('original-accent-color', '');
    }
}
