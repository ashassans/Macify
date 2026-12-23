import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';

import {SignalBag, isDark, launchCommand, runCommand} from './utils.js';

// Mac-style Control Center: one glass popover with toggle tiles, sound
// and brightness sliders, power mode and session actions. Adapted from
// the V2 experiment, rebuilt for the V1.3.1 menu bar: the menu content
// is created once, up front (building items after the menu opens made
// the V1.3 menus look dead), and states are refreshed just before the
// menu opens. Controls that are unavailable on this machine (no Wi-Fi
// radio, no Bluetooth adapter, no backlight, ...) are disabled or
// hidden instead of being dead buttons.
export class MacifyControlCenter {
    constructor(settings, openPreferences, icons, callbacks = {}) {
        this._settings = settings;
        this._openPreferences = openPreferences;
        this._icons = icons;
        this._callbacks = callbacks;
        this._signals = new SignalBag();
        this._tiles = new Map();
        this._destroyed = false;
        this._updatingSliders = false;
        this._powerProfile = null;

        try {
            this._nightLight = new Gio.Settings({
                schema_id: 'org.gnome.settings-daemon.plugins.color',
            });
        } catch (_e) {
            this._nightLight = null;
        }
        try {
            this._notifications = new Gio.Settings({
                schema_id: 'org.gnome.desktop.notifications',
            });
        } catch (_e) {
            this._notifications = null;
        }

        this.button = new PanelMenu.Button(0.0, 'Control Center', false);
        this.button.add_style_class_name('macify-status-button');
        this.button.add_child(this._icons.icon(() => 'control-center'));
        this.button.menu.actor.add_style_class_name('macify-glass-menu');
        this._buildMenu();
        // Refresh states before the menu opens, not after.
        this._signals.connect(this.button, 'captured-event', (_actor, event) => {
            const type = event.type();
            if ((type === Clutter.EventType.BUTTON_PRESS ||
                 type === Clutter.EventType.TOUCH_BEGIN) &&
                !this.button.menu.isOpen)
                this.refreshStates();
            return Clutter.EVENT_PROPAGATE;
        });
        this._signals.connect(this.button.menu, 'open-state-changed',
            (_menu, open) => {
                if (open)
                    this.refreshStates();
            });
        this.refreshStates();
    }

    toggle() {
        this.refreshStates();
        this.button.menu.toggle();
    }

    refresh() {
        // Light/dark popover variant follows the menu bar theme.
        if (isDark(this._settings))
            this.button.menu.actor.remove_style_class_name('macify-glass-menu-light');
        else
            this.button.menu.actor.add_style_class_name('macify-glass-menu-light');
    }

    _buildMenu() {
        const item = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'macify-cc-item',
        });
        const container = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'macify-cc',
            width: 340,
        });

        const header = new St.BoxLayout({style_class: 'macify-cc-header'});
        header.add_child(new St.Label({
            text: 'Control Center',
            style_class: 'macify-cc-header-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        container.add_child(header);

        const grid = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'macify-cc-grid',
        });
        const definitions = [
            ['wifi', 'network-wireless-symbolic', 'Wi-Fi'],
            ['bluetooth', 'bluetooth-symbolic', 'Bluetooth'],
            ['dark', 'weather-clear-night-symbolic', 'Dark Style'],
            ['night', 'night-light-symbolic', 'Night Light'],
            ['focus', 'notifications-disabled-symbolic', 'Focus'],
            ['lock', 'system-lock-screen-symbolic', 'Lock'],
        ];
        for (let i = 0; i < definitions.length; i += 2) {
            const row = new St.BoxLayout({style_class: 'macify-cc-row'});
            for (const [id, icon, title] of definitions.slice(i, i + 2))
                row.add_child(this._makeTile(id, icon, title));
            grid.add_child(row);
        }
        container.add_child(grid);

        // Sound slider with a mute toggle on its icon.
        this._volumeSlider = this._makeSliderRow(
            container, 'audio-volume-high-symbolic', 'Sound',
            value => this._setVolume(value),
            () => this._toggleMute());
        this._brightnessSlider = this._makeSliderRow(
            container, 'display-brightness-symbolic', 'Brightness',
            value => this._setBrightness(value), null);
        this._brightnessRow = this._brightnessSlider._rowBox;

        // Power mode (power-profiles-daemon), hidden when unavailable.
        this._powerRow = new St.Button({
            style_class: 'macify-cc-power-row',
            reactive: true,
            track_hover: true,
            x_expand: true,
            visible: false, // shown once powerprofilesctl answers
        });
        const powerBox = new St.BoxLayout({style_class: 'macify-cc-tile-box'});
        powerBox.add_child(new St.Icon({
            icon_name: 'power-profile-balanced-symbolic',
            icon_size: 18,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const powerText = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        });
        powerText.add_child(new St.Label({
            text: 'Power Mode',
            style_class: 'macify-cc-tile-title',
        }));
        this._powerState = new St.Label({
            text: '…',
            style_class: 'macify-cc-tile-state',
        });
        powerText.add_child(this._powerState);
        powerBox.add_child(powerText);
        powerBox.add_child(new St.Label({
            text: '›',
            style_class: 'macify-cc-chevron',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._powerRow.set_child(powerBox);
        this._powerRow.connect('clicked', () => this._cyclePowerProfile());
        container.add_child(this._powerRow);

        // Session actions, like the old sound/power menu.
        const session = new St.BoxLayout({style_class: 'macify-cc-session'});
        const sessionDefs = [
            ['system-lock-screen-symbolic', 'Lock',
                () => launchCommand('loginctl lock-session')],
            ['media-playback-pause-symbolic', 'Sleep',
                () => launchCommand('systemctl suspend')],
            ['system-reboot-symbolic', 'Restart',
                () => launchCommand('gnome-session-quit --reboot')],
            ['system-shutdown-symbolic', 'Shut Down',
                () => launchCommand('gnome-session-quit --power-off')],
            ['system-log-out-symbolic', 'Log Out',
                () => launchCommand('gnome-session-quit --logout')],
        ];
        for (const [icon, label, action] of sessionDefs) {
            const box = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                style_class: 'macify-cc-session-box',
            });
            box.add_child(new St.Icon({
                icon_name: icon,
                icon_size: 18,
                x_align: Clutter.ActorAlign.CENTER,
            }));
            box.add_child(new St.Label({
                text: label,
                style_class: 'macify-cc-session-label',
                x_align: Clutter.ActorAlign.CENTER,
            }));
            const button = new St.Button({
                style_class: 'macify-cc-session-button',
                child: box,
                x_expand: true,
                reactive: true,
                track_hover: true,
            });
            button.connect('clicked', () => {
                this.button.menu.close();
                action();
            });
            session.add_child(button);
        }
        container.add_child(session);

        const footer = new St.BoxLayout({style_class: 'macify-cc-footer'});
        const systemButton = new St.Button({
            label: 'System Settings…',
            style_class: 'macify-cc-footer-button',
            x_expand: true,
            reactive: true,
            track_hover: true,
        });
        systemButton.connect('clicked', () => {
            this.button.menu.close();
            launchCommand('gnome-control-center');
        });
        footer.add_child(systemButton);
        const macifyButton = new St.Button({
            label: 'Macify Settings…',
            style_class: 'macify-cc-footer-button',
            x_expand: true,
            reactive: true,
            track_hover: true,
        });
        macifyButton.connect('clicked', () => {
            this.button.menu.close();
            this._openPreferences();
        });
        footer.add_child(macifyButton);
        container.add_child(footer);

        item.add_child(container);
        this.button.menu.addMenuItem(item);
    }

    _makeTile(id, iconName, title) {
        const box = new St.BoxLayout({
            style_class: 'macify-cc-tile-box',
            x_expand: true,
        });
        const iconBin = new St.Bin({
            style_class: 'macify-cc-tile-icon',
            child: new St.Icon({icon_name: iconName, icon_size: 18}),
        });
        const textBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            y_align: Clutter.ActorAlign.CENTER,
        });
        textBox.add_child(new St.Label({
            text: title,
            style_class: 'macify-cc-tile-title',
        }));
        const stateLabel = new St.Label({
            text: '…',
            style_class: 'macify-cc-tile-state',
        });
        textBox.add_child(stateLabel);
        box.add_child(iconBin);
        box.add_child(textBox);

        const button = new St.Button({
            style_class: 'macify-cc-tile',
            child: box,
            x_expand: true,
            reactive: true,
            track_hover: true,
        });
        button.connect('clicked', () => this._toggle(id));
        this._tiles.set(id, {button, stateLabel, active: false, available: true});
        return button;
    }

    _makeSliderRow(container, iconName, title, onChange, onIconClicked) {
        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'macify-cc-slider-box',
        });
        box.add_child(new St.Label({
            text: title,
            style_class: 'macify-cc-slider-title',
        }));
        const row = new St.BoxLayout({style_class: 'macify-cc-slider-row'});
        const icon = new St.Icon({
            icon_name: iconName,
            icon_size: 18,
            y_align: Clutter.ActorAlign.CENTER,
        });
        if (onIconClicked) {
            const iconButton = new St.Button({
                style_class: 'macify-cc-slider-icon-button',
                child: icon,
                reactive: true,
                track_hover: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            iconButton.connect('clicked', onIconClicked);
            row.add_child(iconButton);
        } else {
            row.add_child(icon);
        }
        const slider = new Slider(0.5);
        slider.x_expand = true;
        slider.y_align = Clutter.ActorAlign.CENTER;
        slider.connect('notify::value', () => {
            if (!this._updatingSliders)
                onChange(slider.value);
        });
        row.add_child(slider);
        box.add_child(row);
        container.add_child(box);
        slider._rowBox = box;
        slider._icon = icon;
        return slider;
    }

    _setTile(id, active, stateText = null, available = true) {
        const tile = this._tiles.get(id);
        if (!tile)
            return;
        tile.active = active;
        tile.available = available;
        if (active && available)
            tile.button.add_style_class_name('macify-cc-tile-active');
        else
            tile.button.remove_style_class_name('macify-cc-tile-active');
        if (available)
            tile.button.remove_style_class_name('macify-cc-tile-unavailable');
        else
            tile.button.add_style_class_name('macify-cc-tile-unavailable');
        tile.button.reactive = available;
        tile.stateLabel.set_text(
            stateText || (available ? (active ? 'On' : 'Off') : 'Unavailable'));
    }

    _toggle(id) {
        const tile = this._tiles.get(id);
        if (tile && !tile.available)
            return;
        const next = tile ? !tile.active : true;
        switch (id) {
        case 'wifi':
            runCommand(['nmcli', 'radio', 'wifi', next ? 'on' : 'off'],
                () => this.refreshStates());
            this._setTile(id, next);
            break;
        case 'bluetooth':
            runCommand(['bluetoothctl', 'power', next ? 'on' : 'off'],
                () => this.refreshStates());
            this._setTile(id, next);
            break;
        case 'dark':
            this._settings.set_string('dark-mode', next ? 'dark' : 'light');
            this._setTile(id, next);
            break;
        case 'night':
            if (this._nightLight)
                this._nightLight.set_boolean('night-light-enabled', next);
            this._setTile(id, next);
            break;
        case 'focus':
            if (this._notifications)
                this._notifications.set_boolean('show-banners', !next);
            this._setTile(id, next, next ? 'Do Not Disturb' : 'Off');
            break;
        case 'lock':
            this.button.menu.close();
            launchCommand('loginctl lock-session');
            break;
        }
    }

    refreshStates() {
        if (this._destroyed)
            return;
        this.refresh();
        runCommand(['nmcli', 'radio', 'wifi'], (stdout, ok) => {
            if (this._destroyed)
                return;
            const on = ok && stdout.trim() === 'enabled';
            this._setTile('wifi', on, ok ? null : 'Unavailable', ok);
            if (this._callbacks.onWifi)
                this._callbacks.onWifi(on, ok);
        });
        runCommand(['bluetoothctl', 'show'], (stdout, ok) => {
            if (this._destroyed)
                return;
            const hasAdapter = ok && /Powered:/.test(stdout);
            const on = hasAdapter && /Powered:\s*yes/.test(stdout);
            this._setTile('bluetooth', on,
                hasAdapter ? null : 'Unavailable', hasAdapter);
            if (this._callbacks.onBluetooth)
                this._callbacks.onBluetooth(on, hasAdapter);
        });
        this._setTile('dark', isDark(this._settings));
        this._setTile('night',
            this._nightLight
                ? this._nightLight.get_boolean('night-light-enabled')
                : false,
            this._nightLight ? null : 'Unavailable',
            !!this._nightLight);
        const focus = this._notifications
            ? !this._notifications.get_boolean('show-banners')
            : false;
        this._setTile('focus', focus,
            this._notifications
                ? (focus ? 'Do Not Disturb' : 'Off')
                : 'Unavailable',
            !!this._notifications);
        this._setTile('lock', false, 'Lock Screen');
        this._refreshVolume();
        this._refreshBrightness();
        this._refreshPowerProfile();
    }

    _refreshVolume() {
        runCommand(['wpctl', 'get-volume', '@DEFAULT_AUDIO_SINK@'],
            (stdout, ok) => {
                if (this._destroyed)
                    return;
                const match = /Volume:\s*([0-9.]+)/.exec(stdout);
                if (ok && match) {
                    this._applyVolume(Number(match[1]), /MUTED/.test(stdout));
                    return;
                }
                runCommand(['pactl', 'get-sink-volume', '@DEFAULT_SINK@'],
                    (out, pactlOk) => {
                        const percent = /(\d+)%/.exec(out);
                        if (!this._destroyed && pactlOk && percent)
                            this._applyVolume(Number(percent[1]) / 100, false);
                    });
            });
    }

    _applyVolume(value, muted) {
        this._setSlider(this._volumeSlider, value);
        this._volumeMuted = muted;
        this._volumeSlider._icon.icon_name = muted || value === 0
            ? 'audio-volume-muted-symbolic'
            : value < 0.4
                ? 'audio-volume-low-symbolic'
                : 'audio-volume-high-symbolic';
        if (this._callbacks.onVolume)
            this._callbacks.onVolume(value, muted);
    }

    _setVolume(value) {
        const percent = Math.round(Math.max(0, Math.min(1, value)) * 100);
        runCommand(['wpctl', 'set-volume', '@DEFAULT_AUDIO_SINK@', `${percent}%`],
            (_out, ok) => {
                if (!ok) {
                    runCommand(['pactl', 'set-sink-volume',
                        '@DEFAULT_SINK@', `${percent}%`]);
                }
            });
        if (this._callbacks.onVolume)
            this._callbacks.onVolume(value, this._volumeMuted && percent === 0);
    }

    _toggleMute() {
        runCommand(['wpctl', 'set-mute', '@DEFAULT_AUDIO_SINK@', 'toggle'],
            (_out, ok) => {
                if (!ok) {
                    runCommand(['pactl', 'set-sink-mute',
                        '@DEFAULT_SINK@', 'toggle'],
                        () => this._refreshVolume());
                } else {
                    this._refreshVolume();
                }
            });
    }

    _brightnessCall(method, parameters, replyType) {
        return Gio.DBus.session.call_sync(
            'org.gnome.SettingsDaemon.Power',
            '/org/gnome/SettingsDaemon/Power',
            'org.freedesktop.DBus.Properties',
            method,
            parameters,
            replyType,
            Gio.DBusCallFlags.NONE,
            1000,
            null);
    }

    _refreshBrightness() {
        try {
            const result = this._brightnessCall(
                'Get',
                new GLib.Variant('(ss)', [
                    'org.gnome.SettingsDaemon.Power.Screen', 'Brightness']),
                new GLib.VariantType('(v)'));
            const value = result.deep_unpack()[0];
            this._setSlider(this._brightnessSlider, value / 100);
            this._brightnessRow.show();
        } catch (_e) {
            // Desktop PCs often have no controllable backlight.
            this._brightnessRow.hide();
        }
    }

    _setBrightness(value) {
        const percent = Math.round(Math.max(5, Math.min(100, value * 100)));
        try {
            this._brightnessCall(
                'Set',
                new GLib.Variant('(ssv)', [
                    'org.gnome.SettingsDaemon.Power.Screen',
                    'Brightness',
                    new GLib.Variant('i', percent),
                ]),
                null);
        } catch (_e) {
            // No controllable backlight; the row is hidden on refresh.
        }
    }

    _refreshPowerProfile() {
        runCommand(['powerprofilesctl', 'get'], (stdout, ok) => {
            if (this._destroyed)
                return;
            const profile = ok ? stdout.trim() : '';
            if (!profile) {
                this._powerProfile = null;
                this._powerRow.hide();
                return;
            }
            this._powerProfile = profile;
            const labels = {
                'power-saver': 'Power Saver',
                'balanced': 'Balanced',
                'performance': 'Performance',
            };
            this._powerState.set_text(labels[profile] || profile);
            this._powerRow.show();
        });
    }

    _cyclePowerProfile() {
        const order = ['power-saver', 'balanced', 'performance'];
        const index = order.indexOf(this._powerProfile);
        const next = order[(index + 1) % order.length];
        runCommand(['powerprofilesctl', 'set', next],
            () => this._refreshPowerProfile());
    }

    _setSlider(slider, value) {
        this._updatingSliders = true;
        slider.value = Math.max(0, Math.min(1, value));
        this._updatingSliders = false;
    }

    destroy() {
        this._destroyed = true;
        this._signals.disconnectAll();
        this.button.destroy();
    }
}
