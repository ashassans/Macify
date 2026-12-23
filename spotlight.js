import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {
    SignalBag, animationDuration, applyBlur, glassStyle, isDark,
    launchCommand, launchUri,
} from './utils.js';

function evaluateExpression(input) {
    const text = input.replace(/\s+/g, '').replace(/,/g, '.');
    if (!/^[0-9.+\-*/%^()]+$/.test(text) || !/[+\-*/%^]/.test(text))
        return null;
    let pos = 0;

    function parseExpression() {
        let value = parseTerm();
        while (text[pos] === '+' || text[pos] === '-') {
            const op = text[pos++];
            const right = parseTerm();
            value = op === '+' ? value + right : value - right;
        }
        return value;
    }
    function parseTerm() {
        let value = parseFactor();
        while (text[pos] === '*' || text[pos] === '/' || text[pos] === '%') {
            const op = text[pos++];
            const right = parseFactor();
            if (op === '*')
                value *= right;
            else if (op === '/')
                value /= right;
            else
                value %= right;
        }
        return value;
    }
    function parseFactor() {
        let value = parseUnary();
        if (text[pos] === '^') {
            pos++;
            value = value ** parseFactor();
        }
        return value;
    }
    function parseUnary() {
        if (text[pos] === '+') {
            pos++;
            return parseUnary();
        }
        if (text[pos] === '-') {
            pos++;
            return -parseUnary();
        }
        if (text[pos] === '(') {
            pos++;
            const value = parseExpression();
            if (text[pos] !== ')')
                throw new Error('Missing closing parenthesis');
            pos++;
            return value;
        }
        const match = /^[0-9]*\.?[0-9]+/.exec(text.slice(pos));
        if (!match)
            throw new Error('Expected a number');
        pos += match[0].length;
        return Number(match[0]);
    }

    try {
        const value = parseExpression();
        if (pos !== text.length || !Number.isFinite(value))
            return null;
        return Math.round(value * 1e10) / 1e10;
    } catch (_e) {
        return null;
    }
}

export class MacifySpotlight {
    constructor(settings, openPreferences) {
        this._settings = settings;
        this._openPreferences = openPreferences;
        this._signals = new SignalBag();
        this._open = false;
        this._grab = null;
        this._results = [];
        this._resultButtons = [];
        this._selected = 0;
        this._apps = [];
        this._files = [];
        this._destroyed = false;

        this.actor = new St.Widget({
            style_class: 'macify-spotlight-overlay',
            reactive: true,
            visible: false,
            layout_manager: new Clutter.BinLayout(),
        });
        this._dim = new St.Widget({
            style_class: 'macify-spotlight-dim',
            x_expand: true,
            y_expand: true,
            reactive: false,
        });
        this._panel = new St.Widget({
            style_class: 'macify-spotlight-panel',
            reactive: true,
            layout_manager: new Clutter.BinLayout(),
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.START,
        });
        this._background = new St.Widget({
            style_class: 'macify-glass-bg',
            x_expand: true,
            y_expand: true,
            reactive: false,
        });
        const panelContent = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'macify-spotlight-content',
        });

        const searchRow = new St.BoxLayout({
            style_class: 'macify-spotlight-search-row',
            x_expand: true,
        });
        searchRow.add_child(new St.Icon({
            icon_name: 'system-search-symbolic',
            style_class: 'macify-spotlight-search-icon',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._entry = new St.Entry({
            style_class: 'macify-spotlight-entry',
            hint_text: 'Spotlight Search',
            can_focus: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        searchRow.add_child(this._entry);
        panelContent.add_child(searchRow);

        this._resultsBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'macify-spotlight-results',
        });
        panelContent.add_child(this._resultsBox);

        this._panel.add_child(this._background);
        this._panel.add_child(panelContent);
        this.actor.add_child(this._dim);
        this.actor.add_child(this._panel);
        Main.layoutManager.addChrome(this.actor, {
            affectsStruts: false,
            trackFullscreen: true,
        });

        this._signals.connect(this._entry.clutter_text, 'text-changed',
            () => this._updateResults());
        this._signals.connect(this._entry.clutter_text, 'key-press-event',
            (_actor, event) => this._onKeyPress(event));
        this._signals.connect(this.actor, 'button-press-event', (_actor, event) => {
            if (event.get_source() === this.actor || event.get_source() === this._dim)
                this.close();
            return Clutter.EVENT_PROPAGATE;
        });
        this.refresh();
    }

    refresh() {
        if (this._destroyed)
            return;
        const width = this._settings.get_int('spotlight-width');
        this._panel.set_width(width);
        this._background.set_style(glassStyle(this._settings, 'dock-opacity', 28));
        applyBlur(this._background, this._settings.get_int('blur-radius'));
        if (isDark(this._settings))
            this.actor.remove_style_class_name('macify-light');
        else
            this.actor.add_style_class_name('macify-light');
        if (this._open)
            this._position();
    }

    toggle() {
        if (this._open)
            this.close();
        else
            this.open();
    }

    open() {
        if (this._open || this._destroyed)
            return;
        if (Main.overview.visible)
            Main.overview.hide();
        this._loadData();
        this._position();
        this.actor.show();
        this._grab = Main.pushModal(this.actor);
        this._open = true;
        this._entry.set_text('');
        this._updateResults();
        this._entry.grab_key_focus();

        this._panel.set_pivot_point(0.5, 0);
        this._panel.opacity = 0;
        this._panel.set_scale(0.97, 0.97);
        this._panel.ease({
            opacity: 255,
            scale_x: 1,
            scale_y: 1,
            duration: animationDuration(this._settings, 180),
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    close() {
        if (!this._open)
            return;
        this._open = false;
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
        this.actor.hide();
    }

    _position() {
        const monitorIndex = global.display.get_current_monitor();
        const monitor = Main.layoutManager.monitors[monitorIndex] ||
            Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        this.actor.set_position(monitor.x, monitor.y);
        this.actor.set_size(monitor.width, monitor.height);
        this._panel.set_width(Math.min(
            this._settings.get_int('spotlight-width'), monitor.width - 48));
        this._panel.margin_top = Math.round(monitor.height * 0.18);
    }

    _loadData() {
        this._apps = Shell.AppSystem.get_default().get_installed()
            .filter(app => {
                const info = app.get_app_info();
                return !info || info.should_show();
            });
        this._files = [];
        const dirs = [
            GLib.get_home_dir(),
            GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DESKTOP),
            GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOCUMENTS),
            GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD),
            GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_PICTURES),
        ].filter(Boolean);
        for (const dir of [...new Set(dirs)]) {
            try {
                const enumerator = Gio.File.new_for_path(dir).enumerate_children(
                    'standard::name,standard::type,standard::icon',
                    Gio.FileQueryInfoFlags.NONE, null);
                let info;
                while ((info = enumerator.next_file(null)) !== null &&
                       this._files.length < 600) {
                    const name = info.get_name();
                    if (name.startsWith('.'))
                        continue;
                    const path = GLib.build_filenamev([dir, name]);
                    this._files.push({
                        name,
                        path,
                        uri: GLib.filename_to_uri(path, null),
                        icon: info.get_icon(),
                        folder: GLib.path_get_basename(dir),
                    });
                }
                enumerator.close(null);
            } catch (_e) {
                // A missing special folder should not break Spotlight.
            }
        }
    }

    _actions() {
        return [
            {
                title: 'Lock Screen', subtitle: 'Action', terms: 'lock screen sleep',
                iconName: 'system-lock-screen-symbolic',
                activate: () => launchCommand('loginctl lock-session'),
            },
            {
                title: 'Sleep', subtitle: 'Action', terms: 'sleep suspend',
                iconName: 'weather-clear-night-symbolic',
                activate: () => launchCommand('systemctl suspend'),
            },
            {
                title: 'System Settings', subtitle: 'Settings', terms: 'settings preferences control center',
                iconName: 'org.gnome.Settings-symbolic',
                activate: () => launchCommand('gnome-control-center'),
            },
            {
                title: 'Macify Settings', subtitle: 'Settings', terms: 'macify dock topbar customize',
                iconName: 'preferences-system-symbolic',
                activate: () => this._openPreferences(),
            },
            {
                title: 'Toggle Dark Mode', subtitle: 'Appearance', terms: 'dark light appearance theme',
                iconName: 'weather-clear-night-symbolic',
                activate: () => {
                    const next = isDark(this._settings) ? 'light' : 'dark';
                    this._settings.set_string('dark-mode', next);
                },
            },
            {
                title: 'Take Screenshot', subtitle: 'Action', terms: 'screenshot capture screen',
                iconName: 'camera-photo-symbolic',
                activate: () => launchCommand('gnome-screenshot --interactive'),
            },
            {
                title: 'Empty Trash', subtitle: 'Action', terms: 'trash empty delete',
                iconName: 'user-trash-symbolic',
                activate: () => launchUri('trash:///'),
            },
        ];
    }

    _score(query, text) {
        const haystack = text.toLowerCase();
        if (haystack === query)
            return 100;
        if (haystack.startsWith(query))
            return 80;
        if (haystack.split(/\s+/).some(word => word.startsWith(query)))
            return 65;
        if (haystack.includes(query))
            return 45;
        return 0;
    }

    _updateResults() {
        if (!this._open)
            return;
        const query = this._entry.get_text().trim().toLowerCase();
        const results = [];

        if (!query) {
            for (const app of AppFavorites.getAppFavorites().getFavorites().slice(0, 6)) {
                results.push({
                    title: app.get_name(),
                    subtitle: 'Application',
                    icon: () => app.create_icon_texture(34),
                    activate: () => app.activate(),
                    score: 10,
                });
            }
        } else {
            const calculation = evaluateExpression(query);
            if (calculation !== null) {
                results.push({
                    title: String(calculation),
                    subtitle: `Calculator  ·  ${query}`,
                    icon: () => new St.Icon({
                        icon_name: 'accessories-calculator-symbolic', icon_size: 34}),
                    activate: () => {
                        St.Clipboard.get_default().set_text(
                            St.ClipboardType.CLIPBOARD, String(calculation));
                    },
                    score: 120,
                });
            }
            for (const app of this._apps) {
                const info = app.get_app_info();
                const description = info ? info.get_description() || '' : '';
                const score = Math.max(
                    this._score(query, app.get_name()),
                    this._score(query, app.get_id()) - 5,
                    this._score(query, description) - 15);
                if (score > 0) {
                    results.push({
                        title: app.get_name(),
                        subtitle: description || 'Application',
                        icon: () => app.create_icon_texture(34),
                        activate: () => app.activate(),
                        score,
                    });
                }
            }
            for (const action of this._actions()) {
                const score = Math.max(
                    this._score(query, action.title),
                    this._score(query, action.terms) - 10);
                if (score > 0) {
                    results.push({
                        title: action.title,
                        subtitle: action.subtitle,
                        icon: () => new St.Icon({
                            icon_name: action.iconName, icon_size: 34}),
                        activate: action.activate,
                        score,
                    });
                }
            }
            for (const file of this._files) {
                const score = this._score(query, file.name) - 8;
                if (score > 0) {
                    results.push({
                        title: file.name,
                        subtitle: file.folder,
                        icon: () => new St.Icon({gicon: file.icon, icon_size: 34}),
                        activate: () => launchUri(file.uri),
                        score,
                    });
                }
            }
        }

        this._results = results
            .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
            .slice(0, 8);
        this._selected = 0;
        this._renderResults(query);
    }

    _renderResults(query) {
        this._resultsBox.destroy_all_children();
        this._resultButtons = [];
        if (this._results.length === 0) {
            this._resultsBox.add_child(new St.Label({
                text: query ? 'No Results' : 'Start typing to search',
                style_class: 'macify-spotlight-empty',
            }));
            return;
        }
        this._results.forEach((result, index) => {
            const row = new St.BoxLayout({
                style_class: 'macify-spotlight-result-row',
                x_expand: true,
            });
            row.add_child(result.icon());
            const textBox = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            textBox.add_child(new St.Label({
                text: result.title,
                style_class: 'macify-spotlight-result-title',
            }));
            textBox.add_child(new St.Label({
                text: result.subtitle,
                style_class: 'macify-spotlight-result-subtitle',
            }));
            row.add_child(textBox);
            const button = new St.Button({
                style_class: 'macify-spotlight-result',
                child: row,
                x_expand: true,
                reactive: true,
                track_hover: true,
            });
            button.connect('clicked', () => this._activate(index));
            button.connect('notify::hover', () => {
                if (button.hover)
                    this._select(index);
            });
            this._resultsBox.add_child(button);
            this._resultButtons.push(button);
        });
        this._select(0);
    }

    _select(index) {
        if (this._resultButtons.length === 0)
            return;
        this._selected = Math.max(0, Math.min(index, this._resultButtons.length - 1));
        this._resultButtons.forEach((button, i) => {
            if (i === this._selected)
                button.add_style_class_name('macify-spotlight-selected');
            else
                button.remove_style_class_name('macify-spotlight-selected');
        });
    }

    _activate(index = this._selected) {
        const result = this._results[index];
        if (!result)
            return;
        this.close();
        result.activate();
    }

    _onKeyPress(event) {
        const symbol = event.get_key_symbol();
        if (symbol === Clutter.KEY_Escape) {
            this.close();
            return Clutter.EVENT_STOP;
        }
        if (symbol === Clutter.KEY_Down) {
            this._select(this._selected + 1);
            return Clutter.EVENT_STOP;
        }
        if (symbol === Clutter.KEY_Up) {
            this._select(this._selected - 1);
            return Clutter.EVENT_STOP;
        }
        if (symbol === Clutter.KEY_Return || symbol === Clutter.KEY_KP_Enter) {
            this._activate();
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    destroy() {
        this._destroyed = true;
        this.close();
        this._signals.disconnectAll();
        Main.layoutManager.removeChrome(this.actor);
        this.actor.destroy();
    }
}
