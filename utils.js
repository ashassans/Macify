import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

export function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

export function animationDuration(settings, base) {
    const speed = Math.max(50, settings.get_int('animation-speed'));
    return Math.round(base * 100 / speed);
}

export function isDark(settings) {
    const mode = settings.get_string('dark-mode');
    if (mode === 'dark')
        return true;
    if (mode === 'light')
        return false;
    try {
        const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        return iface.get_string('color-scheme') === 'prefer-dark';
    } catch (_e) {
        return true;
    }
}

export function glassStyle(settings, opacityKey, radius) {
    const opacity = clamp(settings.get_int(opacityKey), 0, 100) / 100;
    if (isDark(settings)) {
        return `background-color: rgba(28, 30, 38, ${opacity});` +
            'border: none;' +
            `border-radius: ${radius}px;` +
            `box-shadow: 0 12px 40px rgba(0, 0, 0, ${0.34 * opacity}), ` +
            'inset 0 1px 0 rgba(255, 255, 255, 0.14);';
    }
    return `background-color: rgba(248, 249, 252, ${opacity});` +
        'border: none;' +
        `border-radius: ${radius}px;` +
        `box-shadow: 0 12px 40px rgba(30, 35, 55, ${0.22 * opacity}), ` +
        'inset 0 1px 0 rgba(255, 255, 255, 0.55);';
}

export function dockGlassStyle(settings, radius) {
    const setting = clamp(settings.get_int('dock-opacity'), 0, 100) / 100;
    // Almost invisible at Opacity 0 — just a whisper of frosted glass
    // (8% white) so the Dock shape is barely there. The slider adds
    // solidity smoothly from there, up to 60% at Opacity 100.
    // Shadow and edge highlight scale with the slider too, so at low
    // opacity no visible border/outline is left behind.
    const opacity = clamp(0.08 + setting * 0.52, 0.08, 0.60);
    const shadow = (0.03 + setting * 0.17).toFixed(3);
    const edge = (0.05 + setting * 0.25).toFixed(3);
    const highlight = (0.08 + setting * 0.40).toFixed(3);
    return `background-color: rgba(248, 249, 251, ${opacity});` +
        'border: none;' +
        `border-radius: ${radius}px;` +
        `box-shadow: 0 14px 38px rgba(15, 18, 28, ${shadow}), ` +
        `inset 0 0 0 1px rgba(255, 255, 255, ${edge}), ` +
        `inset 0 1px 0 rgba(255, 255, 255, ${highlight});`;
}

export function makeGlassBackground(settings, opacityKey, radius) {
    const bg = new St.Widget({
        style_class: 'macify-glass-bg',
        x_expand: true,
        y_expand: true,
        reactive: false,
    });
    bg.set_style(glassStyle(settings, opacityKey, radius));
    applyBlur(bg, settings.get_int('blur-radius'));
    return bg;
}

export function applyBlur(actor, radius, brightness = 1.0) {
    const existing = actor.get_effect('macify-blur');
    if (existing && existing.radius === radius &&
        existing.brightness === brightness)
        return;
    actor.remove_effect_by_name('macify-blur');
    if (radius > 0) {
        try {
            actor.add_effect_with_name('macify-blur', new Shell.BlurEffect({
                name: 'macify-blur',
                radius,
                brightness,
                mode: Shell.BlurMode.BACKGROUND,
            }));
        } catch (e) {
            log(`Macify: blur unavailable: ${e.message}`);
        }
    }
}

export function launchCommand(command) {
    try {
        const [ok, argv] = GLib.shell_parse_argv(command);
        if (ok)
            Gio.Subprocess.new(argv, Gio.SubprocessFlags.NONE);
    } catch (e) {
        log(`Macify: could not launch ${command}: ${e.message}`);
    }
}

export function launchUri(uri) {
    try {
        Gio.AppInfo.launch_default_for_uri(uri, null);
    } catch (e) {
        log(`Macify: could not open ${uri}: ${e.message}`);
    }
}

// Run a command without blocking the shell; callback(stdout, success).
export function runCommand(argv, callback = null) {
    try {
        const proc = Gio.Subprocess.new(
            argv,
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        if (callback) {
            proc.communicate_utf8_async(null, null, (_proc, result) => {
                try {
                    const [, stdout] = proc.communicate_utf8_finish(result);
                    callback(stdout || '', proc.get_successful());
                } catch (_e) {
                    callback('', false);
                }
            });
        }
    } catch (_e) {
        if (callback)
            callback('', false);
    }
}

// Macify's own modern line icons, bundled as SVG in icons/. Each icon
// ships in a light-stroke and a dark-stroke variant so it stays readable
// on a dark or a light menu bar without relying on theme recolouring.
export class IconFactory {
    constructor(extensionPath, settings) {
        this._path = extensionPath;
        this._settings = settings;
        this._registry = [];
    }

    _gicon(name) {
        const variant = isDark(this._settings) ? 'light' : 'dark';
        const file = Gio.File.new_for_path(
            `${this._path}/icons/${name}-${variant}.svg`);
        return Gio.FileIcon.new(file);
    }

    // Create an St.Icon showing `name`; remember how to get its current
    // name so refresh() can swap light/dark variants (and state icons).
    icon(getName, size = 16, styleClass = 'macify-status-icon') {
        const actor = new St.Icon({
            gicon: this._gicon(getName()),
            icon_size: size,
            style_class: styleClass,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._registry.push({actor, getName});
        return actor;
    }

    refresh() {
        this._registry = this._registry.filter(({actor}) => {
            try {
                return !!actor.get_parent() || actor.visible !== undefined;
            } catch (_e) {
                return false;
            }
        });
        for (const {actor, getName} of this._registry) {
            try {
                actor.gicon = this._gicon(getName());
            } catch (_e) {
                // Actor already destroyed.
            }
        }
    }
}

export class SignalBag {
    constructor() {
        this._items = [];
    }

    connect(object, signal, callback) {
        try {
            const id = object.connect(signal, callback);
            this._items.push([object, id]);
            return id;
        } catch (e) {
            log(`Macify: could not connect ${signal}: ${e.message}`);
            return 0;
        }
    }

    disconnectAll() {
        for (const [object, id] of this._items.reverse()) {
            try {
                if (id)
                    object.disconnect(id);
            } catch (_e) {
                // The object may already have been destroyed.
            }
        }
        this._items = [];
    }
}
