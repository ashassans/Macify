import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';

import {SignalBag, isDark} from './utils.js';

const PREFIX = 'org.mpris.MediaPlayer2.';
const PATH = '/org/mpris/MediaPlayer2';
const ROOT = 'org.mpris.MediaPlayer2';
const PLAYER = 'org.mpris.MediaPlayer2.Player';

function formatTime(microseconds) {
    const total = Math.max(0, Math.floor(microseconds / 1e6));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = String(total % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

// TopBar media button: shows the active MPRIS player (browser, Spotify,
// VLC...) with art, title, seek bar and previous / play / next.
export class MacifyMediaControl {
    constructor(settings, icons) {
        this._settings = settings;
        this._icons = icons;
        this._signals = new SignalBag();
        this._players = new Map();
        this._selected = null;
        this._cancellable = new Gio.Cancellable();
        this._timer = 0;
        this._position = 0;
        this._length = 0;
        this._dragging = false;

        this.button = new PanelMenu.Button(0.0, 'Media Control', false);
        this.button.add_style_class_name('macify-status-button');
        this.button.menu.actor.add_style_class_name('macify-glass-menu');
        this.button.add_child(this._icons.icon(() => 'media'));
        this._buildMenu();

        this._signals.connect(this.button.menu, 'open-state-changed',
            (_menu, open) => {
                this._stopTimer();
                if (!open)
                    return;
                this._selected = this._bestPlayer();
                this._update();
                this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
                    this._readPosition();
                    return GLib.SOURCE_CONTINUE;
                });
            });

        this._nameSub = Gio.DBus.session.signal_subscribe(
            'org.freedesktop.DBus', 'org.freedesktop.DBus', 'NameOwnerChanged',
            '/org/freedesktop/DBus', null, Gio.DBusSignalFlags.NONE,
            (_c, _sender, _path, _iface, _signal, params) => {
                const [name, oldOwner, newOwner] = params.deepUnpack();
                if (!name.startsWith(PREFIX))
                    return;
                if (oldOwner)
                    this._removePlayer(name);
                if (newOwner)
                    this._addPlayer(name);
            });

        Gio.DBus.session.call(
            'org.freedesktop.DBus', '/org/freedesktop/DBus',
            'org.freedesktop.DBus', 'ListNames', null, null,
            Gio.DBusCallFlags.NONE, -1, this._cancellable, (bus, res) => {
                try {
                    const [names] = bus.call_finish(res).deepUnpack();
                    names.filter(n => n.startsWith(PREFIX))
                        .forEach(n => this._addPlayer(n));
                } catch (_e) {
                    // Cancelled or no session bus.
                }
            });

        this.refresh();
        this._update();
    }

    _addPlayer(name) {
        if (this._players.has(name))
            return;
        const player = {name, playedAt: 0, proxy: null, root: null, signal: 0};
        this._players.set(name, player);
        const create = (iface, done) => Gio.DBusProxy.new(
            Gio.DBus.session, Gio.DBusProxyFlags.NONE, null, name, PATH, iface,
            this._cancellable, (_o, res) => {
                try {
                    const proxy = Gio.DBusProxy.new_finish(res);
                    if (this._players.get(name) === player)
                        done(proxy);
                } catch (_e) {
                    // Player vanished while connecting.
                }
            });
        create(PLAYER, proxy => {
            player.proxy = proxy;
            player.signal = proxy.connect('g-properties-changed', () => {
                if (this._get(player, 'PlaybackStatus') === 'Playing')
                    player.playedAt = GLib.get_monotonic_time();
                this._update();
            });
            this._update();
        });
        create(ROOT, root => {
            player.root = root;
            this._update();
        });
    }

    _removePlayer(name) {
        const player = this._players.get(name);
        if (!player)
            return;
        if (player.signal)
            player.proxy.disconnect(player.signal);
        this._players.delete(name);
        if (this._selected === player)
            this._selected = null;
        this._update();
    }

    _get(player, property) {
        return player?.proxy?.get_cached_property(property)?.recursiveUnpack();
    }

    _bestPlayer() {
        const ready = [...this._players.values()].filter(p => p.proxy);
        const rank = p => ({Playing: 2, Paused: 1})[this._get(p, 'PlaybackStatus')] ?? 0;
        ready.sort((a, b) => rank(b) - rank(a) || b.playedAt - a.playedAt);
        return ready[0] ?? null;
    }

    _appName(player) {
        return player.root?.get_cached_property('Identity')?.unpack() ??
            player.name.slice(PREFIX.length).split('.')[0];
    }

    _makeButton(iconName, onClick, styleClass = 'macify-media-control') {
        const button = new St.Button({
            style_class: styleClass,
            can_focus: true,
            child: new St.Icon({icon_name: iconName, icon_size: 18}),
        });
        button.connect('clicked', onClick);
        return button;
    }

    _call(method, args = null) {
        this._selected?.proxy?.call(method, args, Gio.DBusCallFlags.NONE, -1, null, null);
    }

    _buildMenu() {
        const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'macify-media',
            width: 300,
        });
        this._switcher = new St.BoxLayout({style_class: 'macify-media-switcher'});
        box.add_child(this._switcher);

        const info = new St.BoxLayout({style_class: 'macify-media-info'});
        this._art = new St.Icon({icon_size: 64, style_class: 'macify-media-art'});
        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._title = new St.Label({style_class: 'macify-media-title'});
        this._artist = new St.Label({style_class: 'macify-media-artist'});
        for (const label of [this._title, this._artist]) {
            label.clutter_text.ellipsize = 3; // Pango.EllipsizeMode.END
            text.add_child(label);
        }
        info.add_child(this._art);
        info.add_child(text);
        box.add_child(info);

        this._slider = new Slider(0);
        this._slider.connect('drag-begin', () => {
            this._dragging = true;
        });
        this._slider.connect('drag-end', () => {
            this._dragging = false;
            this._seek();
        });
        this._slider.connect('notify::value', () => {
            if (this._dragging)
                this._elapsed.text = formatTime(this._slider.value * this._length);
        });
        box.add_child(this._slider);

        this._times = new St.BoxLayout();
        this._elapsed = new St.Label({style_class: 'macify-media-time', x_expand: true});
        this._total = new St.Label({style_class: 'macify-media-time'});
        this._times.add_child(this._elapsed);
        this._times.add_child(this._total);
        box.add_child(this._times);

        const controls = new St.BoxLayout({
            style_class: 'macify-media-controls',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._prev = this._makeButton('media-skip-backward-symbolic',
            () => this._call('Previous'));
        this._play = this._makeButton('media-playback-start-symbolic',
            () => this._call('PlayPause'));
        this._next = this._makeButton('media-skip-forward-symbolic',
            () => this._call('Next'));
        [this._prev, this._play, this._next].forEach(b => controls.add_child(b));
        box.add_child(controls);

        item.add_child(box);
        this.button.menu.addMenuItem(item);
        this._details = [this._slider, this._times, controls];
    }

    _update() {
        if (!this._selected?.proxy)
            this._selected = this._bestPlayer();
        const player = this._selected;

        this._switcher.destroy_all_children();
        const ready = [...this._players.values()].filter(p => p.proxy);
        this._switcher.visible = ready.length > 1;
        for (const p of ready) {
            const chip = new St.Button({
                label: this._appName(p),
                style_class: 'macify-media-chip',
                can_focus: true,
            });
            if (p === player)
                chip.add_style_pseudo_class('checked');
            chip.connect('clicked', () => {
                this._selected = p;
                // Rebuild after this click handler returns.
                GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                    if (!this._cancellable.is_cancelled())
                        this._update();
                    return GLib.SOURCE_REMOVE;
                });
            });
            this._switcher.add_child(chip);
        }

        this._details.forEach(actor => (actor.visible = !!player));
        if (!player) {
            this._title.text = 'কোনো মিডিয়া চলছে না';
            this._artist.text = '';
            this._art.gicon = null;
            this._art.icon_name = 'audio-x-generic-symbolic';
            return;
        }

        const meta = this._get(player, 'Metadata') ?? {};
        this._title.text = String(meta['xesam:title'] || this._appName(player));
        this._artist.text = [meta['xesam:artist']].flat().filter(Boolean).join(', ') ||
            this._appName(player);
        const art = meta['mpris:artUrl'];
        if (art) {
            this._art.gicon = new Gio.FileIcon({file: Gio.File.new_for_uri(art)});
        } else {
            this._art.gicon = null;
            this._art.icon_name = 'audio-x-generic-symbolic';
        }
        this._length = Number(meta['mpris:length'] ?? 0);
        this._trackId = meta['mpris:trackid'];
        this._play.child.icon_name = this._get(player, 'PlaybackStatus') === 'Playing'
            ? 'media-playback-pause-symbolic'
            : 'media-playback-start-symbolic';
        this._prev.reactive = this._get(player, 'CanGoPrevious') !== false;
        this._next.reactive = this._get(player, 'CanGoNext') !== false;
        this._prev.opacity = this._prev.reactive ? 255 : 90;
        this._next.opacity = this._next.reactive ? 255 : 90;
        this._slider.visible = this._times.visible = this._length > 0;
        this._slider.reactive = this._get(player, 'CanSeek') === true;
        this._total.text = formatTime(this._length);
        if (this.button.menu.isOpen)
            this._readPosition();
    }

    // Position never emits change signals, so ask for it while open.
    _readPosition() {
        const player = this._selected;
        if (!player?.proxy || this._length <= 0)
            return;
        Gio.DBus.session.call(
            player.name, PATH, 'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', [PLAYER, 'Position']), null,
            Gio.DBusCallFlags.NONE, -1, this._cancellable, (bus, res) => {
                try {
                    const [value] = bus.call_finish(res).recursiveUnpack();
                    if (this._selected !== player || this._dragging)
                        return;
                    this._position = Number(value);
                    this._slider.value = Math.min(1, this._position / this._length);
                    this._elapsed.text = formatTime(this._position);
                } catch (_e) {
                    // Player closed or has no position.
                }
            });
    }

    _seek() {
        if (!this._trackId || this._length <= 0)
            return;
        const target = Math.round(this._slider.value * this._length);
        this._call('SetPosition',
            new GLib.Variant('(ox)', [this._trackId, target]));
    }

    refresh() {
        if (isDark(this._settings))
            this.button.menu.actor.remove_style_class_name('macify-glass-menu-light');
        else
            this.button.menu.actor.add_style_class_name('macify-glass-menu-light');
    }

    _stopTimer() {
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
    }

    destroy() {
        this._cancellable.cancel();
        this._stopTimer();
        this._signals.disconnectAll();
        Gio.DBus.session.signal_unsubscribe(this._nameSub);
        for (const player of this._players.values()) {
            if (player.signal)
                player.proxy.disconnect(player.signal);
        }
        this._players.clear();
        this.button.destroy();
    }
}
