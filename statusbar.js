import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import {MacifyClipboard} from './clipboard.js';
import {MacifyControlCenter} from './controlcenter.js';
import {MacifyMediaControl} from './mediacontrol.js';
import {MacifyInputSource} from './inputsource.js';
import {MacifySystemMonitor} from './sysmonitor.js';
import {SignalBag, launchCommand, runCommand} from './utils.js';

// The modern right side of the menu bar: Macify's own clean icon set
// (Clipboard, System Monitor, Wi-Fi, Bluetooth, Sound, Battery,
// Spotlight search, then the clock at the far right) replacing the
// cluttered original status/extension icons.
//
// Hiding the originals is fully reversible: every hidden actor's
// original visibility is remembered and restored when the setting is
// turned off or Macify is disabled. Indicators added later by other
// extensions are hidden too, while the setting is on.
export class MacifyStatusBar {
    constructor(settings, icons, openPreferences, openSpotlight, getClock) {
        this._settings = settings;
        this._icons = icons;
        this._openPreferences = openPreferences;
        this._openSpotlight = openSpotlight;
        this._getClock = getClock; // () => {container, onRight}
        this._signals = new SignalBag();
        this._destroyed = false;
        this._owned = new Set(); // containers belonging to Macify
        this._originalVisibility = new Map();
        this._watched = new Set();
        this._ordering = false;
        this._orderSource = 0;
        this._state = {
            wifi: true,
            wifiAvailable: true,
            bluetooth: false,
            bluetoothAvailable: false,
            volume: 0.5,
            muted: false,
            battery: null, // {percent, charging}
        };

        this._rightBox = Main.panel._rightBox;

        this._clipboard = new MacifyClipboard(settings, icons);
        this._systemMonitor = new MacifySystemMonitor(settings, icons);
        this._media = new MacifyMediaControl(settings, icons);
        this._input = new MacifyInputSource(settings);
        this._controlCenter = new MacifyControlCenter(
            settings, openPreferences, icons, {
                onWifi: (on, available) => {
                    this._state.wifi = on;
                    this._state.wifiAvailable = available;
                    this._icons.refresh();
                    this.refresh();
                },
                onBluetooth: (on, available) => {
                    this._state.bluetooth = on;
                    this._state.bluetoothAvailable = available;
                    this._icons.refresh();
                    this.refresh();
                },
                onVolume: (value, muted) => {
                    this._state.volume = value;
                    this._state.muted = muted;
                    this._icons.refresh();
                },
            });

        this._wifiButton = this._makeActionButton('Wi-Fi',
            () => this._state.wifi && this._state.wifiAvailable
                ? 'wifi'
                : 'wifi-off',
            () => this._openControlCenterOr('gnome-control-center wifi'));
        this._bluetoothButton = this._makeActionButton('Bluetooth',
            () => 'bluetooth',
            () => this._openControlCenterOr('gnome-control-center bluetooth'));
        this._soundButton = this._makeActionButton('Sound',
            () => this._state.muted || this._state.volume === 0
                ? 'volume-muted'
                : this._state.volume < 0.4
                    ? 'volume-low'
                    : 'volume',
            () => this._openControlCenterOr('gnome-control-center sound'));
        this._batteryButton = this._makeActionButton('Battery',
            () => this._state.battery && this._state.battery.percent <= 20 &&
                    !this._state.battery.charging
                ? 'battery-low'
                : 'battery',
            () => this._openControlCenterOr('gnome-control-center power'));
        this._batteryLabel = new St.Label({
            text: '',
            style_class: 'macify-battery-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        // PanelMenu.Button stacks children; wrap icon + label in a row.
        const batteryIcon = this._batteryButton.get_first_child();
        this._batteryButton.remove_child(batteryIcon);
        const batteryBox = new St.BoxLayout({
            style_class: 'macify-battery-box',
            y_align: Clutter.ActorAlign.CENTER,
        });
        batteryBox.add_child(batteryIcon);
        batteryBox.add_child(this._batteryLabel);
        this._batteryButton.add_child(batteryBox);
        this._searchButton = this._makeActionButton('Spotlight Search',
            () => 'search',
            () => this._openSpotlight());

        // Desired left-to-right order before the clock.
        this._entries = [
            ['macify-clipboard', this._clipboard.button],
            ['macify-system-monitor', this._systemMonitor.button],
            ['macify-media', this._media.button],
            ['macify-input-source', this._input.button],
            ['macify-wifi', this._wifiButton],
            ['macify-bluetooth', this._bluetoothButton],
            ['macify-sound', this._soundButton],
            ['macify-battery', this._batteryButton],
            ['macify-control-center', this._controlCenter.button],
            ['macify-search', this._searchButton],
        ];
        for (const [role, button] of this._entries) {
            Main.panel.addToStatusArea(role, button, 0, 'right');
            this._owned.add(button.container);
        }

        // Hide indicators other extensions add later, and keep our
        // order (clock last) when the right box changes.
        this._signals.connect(this._rightBox, 'child-added',
            (_box, actor) => {
                if (this._ordering || this._destroyed)
                    return;
                this._applyIndicatorVisibility(actor);
                this._scheduleOrder();
            });

        try {
            const monitor = Gio.NetworkMonitor.get_default();
            this._signals.connect(monitor, 'notify::network-available',
                () => this._refreshNetwork());
            this._signals.connect(monitor, 'notify::connectivity',
                () => this._refreshNetwork());
        } catch (_e) {
            // Network state then comes from Control Center refreshes.
        }

        this._pollSource = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, 30, () => {
                if (this._destroyed)
                    return GLib.SOURCE_REMOVE;
                this._pollStates();
                return GLib.SOURCE_CONTINUE;
            });

        this._pollStates();
        this.refresh();
    }

    _makeActionButton(name, getIconName, onClick) {
        const button = new PanelMenu.Button(0.0, name, true);
        button.add_style_class_name('macify-status-button');
        button.add_child(this._icons.icon(getIconName));
        const activate = () => {
            if (!this._destroyed)
                onClick();
        };
        this._signals.connect(button, 'button-press-event',
            (_actor, event) => {
                if (event.get_button() === 1) {
                    activate();
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
            });
        this._signals.connect(button, 'touch-event', (_actor, event) => {
            if (event.type() === Clutter.EventType.TOUCH_END) {
                activate();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._signals.connect(button, 'key-press-event', (_actor, event) => {
            const symbol = event.get_key_symbol();
            if (symbol === Clutter.KEY_Return ||
                symbol === Clutter.KEY_KP_Enter ||
                symbol === Clutter.KEY_space) {
                activate();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        return button;
    }

    _openControlCenterOr(fallbackCommand) {
        if (this._settings.get_boolean('enable-control-center'))
            this._controlCenter.toggle();
        else
            launchCommand(fallbackCommand);
    }

    get _hideOriginals() {
        return this._settings.get_boolean('show-modern-status-icons') &&
            this._settings.get_boolean('hide-original-indicators');
    }

    refresh() {
        if (this._destroyed)
            return;
        const modern = this._settings.get_boolean('show-modern-status-icons');
        this._clipboard.button.visible =
            this._settings.get_boolean('enable-clipboard');
        this._systemMonitor.button.visible =
            this._settings.get_boolean('enable-system-monitor');
        this._media.button.visible =
            this._settings.get_boolean('enable-media-control');
        this._input.button.visible =
            this._settings.get_boolean('enable-input-source');
        this._controlCenter.button.visible =
            this._settings.get_boolean('enable-control-center');
        this._wifiButton.visible = modern;
        this._bluetoothButton.visible =
            modern && this._state.bluetoothAvailable;
        this._soundButton.visible = modern;
        this._batteryButton.visible = modern && !!this._state.battery;
        this._searchButton.visible =
            modern && this._settings.get_boolean('enable-spotlight');
        if (this._state.battery) {
            this._batteryLabel.text =
                this._settings.get_boolean('battery-percentage')
                    ? `${this._state.battery.percent}%`
                    : '';
        }
        this._clipboard.refresh();
        this._systemMonitor.refresh();
        this._controlCenter.refresh();
        this._media.refresh();
        this._input.refresh();
        this._icons.refresh();
        this._applyAllIndicatorVisibility();
        this.orderRightBox();
    }

    _isClock(actor) {
        const clock = this._getClock();
        return clock && clock.container === actor;
    }

    _isProtected(actor) {
        // Never hide privacy indicators.
        const area = Main.panel.statusArea;
        for (const role of ['screenRecording', 'screenSharing']) {
            const indicator = area[role];
            if (indicator && indicator.container === actor)
                return true;
        }
        return false;
    }

    _applyIndicatorVisibility(actor) {
        if (!actor || this._owned.has(actor) || this._isClock(actor) ||
            this._isProtected(actor))
            return;
        if (!this._watched.has(actor)) {
            this._watched.add(actor);
            this._signals.connect(actor, 'destroy', () => {
                this._watched.delete(actor);
                this._originalVisibility.delete(actor);
            });
            // Some indicators re-show themselves; keep them hidden
            // while the setting is on.
            this._signals.connect(actor, 'notify::visible', () => {
                if (!this._destroyed && this._hideOriginals && actor.visible &&
                    !this._owned.has(actor) && !this._isClock(actor) &&
                    !this._isProtected(actor))
                    actor.visible = false;
            });
        }
        if (this._hideOriginals) {
            if (!this._originalVisibility.has(actor))
                this._originalVisibility.set(actor, actor.visible);
            actor.visible = false;
        } else if (this._originalVisibility.has(actor)) {
            actor.visible = this._originalVisibility.get(actor);
            this._originalVisibility.delete(actor);
        }
    }

    _applyAllIndicatorVisibility() {
        for (const actor of this._rightBox.get_children())
            this._applyIndicatorVisibility(actor);
        if (!this._hideOriginals)
            this._restoreOriginals();
    }

    _restoreOriginals() {
        for (const [actor, visible] of this._originalVisibility) {
            try {
                actor.visible = visible;
            } catch (_e) {
                // Actor already destroyed.
            }
        }
        this._originalVisibility.clear();
    }

    _scheduleOrder() {
        if (this._orderSource || this._destroyed)
            return;
        this._orderSource = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._orderSource = 0;
            if (!this._destroyed)
                this.orderRightBox();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Macify icons in order, clock last; hidden originals stay before.
    orderRightBox() {
        if (this._destroyed || this._ordering)
            return;
        const clock = this._getClock();
        const ordered = this._entries.map(([, button]) => button.container);
        if (clock && clock.onRight && clock.container)
            ordered.push(clock.container);
        // Already in order at the end? Leave the actors alone, so an
        // open Control Center/clipboard menu is never disturbed by a
        // background refresh reparenting its button.
        const children = this._rightBox.get_children();
        const tail = children.slice(children.length - ordered.length);
        if (tail.length === ordered.length &&
            tail.every((actor, i) => actor === ordered[i]))
            return;
        this._ordering = true;
        try {
            for (const actor of ordered) {
                if (actor.get_parent() === this._rightBox)
                    this._rightBox.remove_child(actor);
            }
            for (const actor of ordered)
                this._rightBox.add_child(actor);
        } finally {
            this._ordering = false;
        }
    }

    _refreshNetwork() {
        try {
            const monitor = Gio.NetworkMonitor.get_default();
            this._state.wifi = monitor.network_available;
            this._state.wifiAvailable = true;
        } catch (_e) {
            // Keep the last known state.
        }
        this._icons.refresh();
    }

    _pollStates() {
        this._refreshNetwork();
        runCommand(['bluetoothctl', 'show'], (stdout, ok) => {
            if (this._destroyed)
                return;
            this._state.bluetoothAvailable = ok && /Powered:/.test(stdout);
            this._state.bluetooth =
                this._state.bluetoothAvailable && /Powered:\s*yes/.test(stdout);
            this.refresh();
        });
        runCommand(['wpctl', 'get-volume', '@DEFAULT_AUDIO_SINK@'],
            (stdout, ok) => {
                if (this._destroyed)
                    return;
                const match = /Volume:\s*([0-9.]+)/.exec(stdout);
                if (ok && match) {
                    this._state.volume = Number(match[1]);
                    this._state.muted = /MUTED/.test(stdout);
                    this._icons.refresh();
                }
            });
        this._state.battery = this._readBattery();
        this.refresh();
    }

    _readBattery() {
        try {
            const base = Gio.File.new_for_path('/sys/class/power_supply');
            const enumerator = base.enumerate_children(
                'standard::name', Gio.FileQueryInfoFlags.NONE, null);
            let info;
            while ((info = enumerator.next_file(null)) !== null) {
                const dir = base.get_child(info.get_name());
                const read = name => {
                    try {
                        const [, contents] = dir.get_child(name)
                            .load_contents(null);
                        return new TextDecoder().decode(contents).trim();
                    } catch (_e) {
                        return null;
                    }
                };
                if (read('type') !== 'Battery')
                    continue;
                const capacity = Number(read('capacity'));
                if (!Number.isFinite(capacity))
                    continue;
                const status = read('status') || '';
                return {
                    percent: Math.round(capacity),
                    charging: status === 'Charging' || status === 'Full',
                };
            }
        } catch (_e) {
            // No battery (typical desktop PC): icon stays hidden.
        }
        return null;
    }

    destroy() {
        this._destroyed = true;
        this._signals.disconnectAll();
        if (this._pollSource)
            GLib.source_remove(this._pollSource);
        if (this._orderSource)
            GLib.source_remove(this._orderSource);
        this._restoreOriginals();
        this._clipboard.destroy();
        this._systemMonitor.destroy();
        this._controlCenter.destroy();
        this._media.destroy();
        this._input.destroy();
        for (const button of [this._wifiButton, this._bluetoothButton,
            this._soundButton, this._batteryButton, this._searchButton])
            button.destroy();
    }
}
