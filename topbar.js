import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {MacifyStatusBar} from './statusbar.js';
import {MacifyCalendar} from './calendarpanel.js';
import {
    IconFactory, SignalBag, applyBlur, clamp, isDark, launchCommand, launchUri,
} from './utils.js';

const MENU_LABELS = ['File', 'Edit', 'View', 'Go', 'Window', 'Help'];

export class MacifyTopBar {
    constructor(settings, openPreferences, extensionPath, openSpotlight) {
        this._settings = settings;
        this._openPreferences = openPreferences;
        this._extensionPath = extensionPath;
        this._openSpotlight = openSpotlight;
        this._statusBar = null;
        this._signals = new SignalBag();
        this._destroyed = false;
        this._updatingClock = false;
        this._menuButtons = [];
        this._menuEntries = [];
        this._rebuildSource = 0;
        this._shortcutSource = 0;

        this._panel = Main.panel;
        this._panelBox = Main.layoutManager.panelBox;
        this._originalPanelStyle = this._panel.get_style();
        this._originalPanelBoxHeight = this._panelBox.height;
        this._originalMargins = {
            top: this._panel.margin_top,
            left: this._panel.margin_left,
            right: this._panel.margin_right,
        };

        const activities = Main.panel.statusArea.activities;
        this._activities = activities ? activities.container : null;
        this._activitiesWasVisible = this._activities ? this._activities.visible : true;

        const dateMenu = Main.panel.statusArea.dateMenu;
        this._dateMenu = dateMenu || null;
        this._clockContainer = dateMenu ? dateMenu.container : null;
        this._clockParent = this._clockContainer ? this._clockContainer.get_parent() : null;
        this._clockIndex = this._clockParent && this._clockContainer
            ? this._clockParent.get_children().indexOf(this._clockContainer)
            : -1;
        this._clockLabel = dateMenu && dateMenu._clockDisplay
            ? dateMenu._clockDisplay
            : null;
        if (this._clockLabel)
            this._clockLabel.add_style_class_name('macify-clock-label');

        // Left side, macOS menu-bar order: logo, bold app name, menus.
        this._logoButton = new PanelMenu.Button(0.0, 'Macify Menu', false);
        this._logoButton.add_style_class_name('macify-menu-button');
        this._logoButton.add_child(new St.Icon({
            icon_name: 'start-here-symbolic',
            style_class: 'system-status-icon macify-logo-icon',
        }));
        this._buildLogoMenu();
        Main.panel.addToStatusArea('macify-logo', this._logoButton, 0, 'left');

        this._appButton = new PanelMenu.Button(0.0, 'Active Application', false);
        this._appButton.add_style_class_name('macify-menu-button');
        this._appLabel = new St.Label({
            text: 'Desktop',
            style_class: 'macify-app-name',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._appButton.add_child(this._appLabel);
        Main.panel.addToStatusArea('macify-app-name', this._appButton, 1, 'left');
        this._watchMenuButton(this._appButton, () => this._buildAppMenu());

        MENU_LABELS.forEach((label, i) => {
            const button = new PanelMenu.Button(0.0, `${label} Menu`, false);
            button.add_style_class_name('macify-menu-button');
            button.add_child(new St.Label({
                text: label,
                style_class: 'macify-menu-label',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            Main.panel.addToStatusArea(
                `macify-menu-${label.toLowerCase()}`, button, 2 + i, 'left');
            this._watchMenuButton(button,
                () => this._buildMenu(label, button.menu));
            this._menuButtons.push(button);
            this._menuEntries.push({label, button});
        });

        const tracker = Shell.WindowTracker.get_default();
        this._signals.connect(tracker, 'notify::focus-app',
            () => this._onFocusChanged());
        this._signals.connect(global.display, 'notify::focus-window',
            () => this._onFocusChanged());
        this._signals.connect(Main.layoutManager, 'monitors-changed',
            () => this.refresh());
        if (this._clockLabel) {
            this._signals.connect(this._clockLabel, 'notify::text',
                () => this._updateClock());
        }
        this._clockSource = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 20, () => {
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            this._updateClock();
            return GLib.SOURCE_CONTINUE;
        });

        // Modern right side: Macify's own status icons, Control Center
        // and text-only clipboard, replacing the original indicators.
        this._icons = new IconFactory(this._extensionPath, settings);
        this._statusBar = new MacifyStatusBar(
            settings, this._icons, openPreferences, openSpotlight,
            () => ({
                container: this._clockContainer,
                onRight: settings.get_boolean('clock-on-right'),
            }));

        this._calendar = this._dateMenu
            ? new MacifyCalendar(settings, this._dateMenu) : null;

        this.refresh();
        this._updateAppName();
        // Populate every menu up front. Building items only after
        // 'open-state-changed' fired meant PopupMenu had already opened
        // (and sized/positioned itself) while still empty, so the menus
        // appeared to do nothing when clicked.
        this._rebuildAllMenus();
    }

    // Rebuild a menu just before PanelMenu.Button toggles it open, and
    // refresh all menus after one closes so state labels (fullscreen,
    // zoom, window checkmark, ...) never go stale. The panel's own
    // PopupMenuManager already provides macOS-style hover switching
    // between these buttons while a menu is open.
    _watchMenuButton(button, rebuild) {
        this._signals.connect(button, 'captured-event', (_actor, event) => {
            const type = event.type();
            if ((type === Clutter.EventType.BUTTON_PRESS ||
                 type === Clutter.EventType.TOUCH_BEGIN) &&
                !button.menu.isOpen)
                rebuild();
            return Clutter.EVENT_PROPAGATE;
        });
        this._signals.connect(button, 'enter-event', () => {
            // Hover-switching from another open menu: make sure this
            // menu's items are fresh before the manager opens it.
            if (!button.menu.isOpen && this._anyMenuOpen())
                rebuild();
            return Clutter.EVENT_PROPAGATE;
        });
        this._signals.connect(button.menu, 'open-state-changed',
            (_menu, open) => {
                if (!open)
                    this._scheduleRebuild();
            });
    }

    _anyMenuOpen() {
        if (this._logoButton.menu.isOpen || this._appButton.menu.isOpen)
            return true;
        return this._menuButtons.some(button => button.menu.isOpen);
    }

    _onFocusChanged() {
        this._updateAppName();
        this._scheduleRebuild();
    }

    _scheduleRebuild() {
        if (this._destroyed || this._rebuildSource)
            return;
        // Idle, so a focus change caused by a menu action itself (or a
        // menu that is still closing) settles before items are rebuilt.
        this._rebuildSource = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._rebuildSource = 0;
            if (!this._destroyed && !this._anyMenuOpen())
                this._rebuildAllMenus();
            return GLib.SOURCE_REMOVE;
        });
    }

    _rebuildAllMenus() {
        if (this._destroyed)
            return;
        this._buildAppMenu();
        for (const {label, button} of this._menuEntries)
            this._buildMenu(label, button.menu);
    }

    refresh() {
        if (this._destroyed)
            return;
        const dark = isDark(this._settings);
        const opacity = this._settings.get_int('topbar-opacity') / 100;
        const floating = this._settings.get_boolean('topbar-floating');
        // Slim like a macOS menu bar, never a tall panel.
        const height = clamp(this._settings.get_int('topbar-height'), 28, 32);

        this._panel.add_style_class_name('macify-panel');
        if (dark)
            this._panel.remove_style_class_name('macify-panel-light');
        else
            this._panel.add_style_class_name('macify-panel-light');

        const background = dark
            ? `rgba(24, 26, 34, ${opacity})`
            : `rgba(248, 249, 252, ${opacity})`;
        const hairline = dark
            ? 'rgba(255, 255, 255, 0.14)'
            : 'rgba(30, 35, 55, 0.12)';
        this._panel.set_style(
            `background-color: ${background};` +
            'border: none;' +
            (floating ? '' : `border-bottom: 1px solid ${hairline};`) +
            `border-radius: ${floating ? 14 : 0}px;` +
            `height: ${height}px;`);
        applyBlur(this._panel, this._settings.get_int('blur-radius'));
        this._panelBox.set_height(height + (floating ? 8 : 0));
        this._panel.margin_top = floating ? 8 : this._originalMargins.top;
        this._panel.margin_left = floating ? 10 : this._originalMargins.left;
        this._panel.margin_right = floating ? 10 : this._originalMargins.right;

        if (this._activities) {
            this._activities.visible =
                !this._settings.get_boolean('hide-activities') &&
                this._activitiesWasVisible;
        }
        this._logoButton.visible = this._settings.get_boolean('show-logo-menu');
        const showApp = this._settings.get_boolean('show-app-name');
        this._appButton.visible = showApp;
        // Keep the menu labels only when there is room for them, so a
        // small screen never gets a crowded, overlapping menu bar.
        const monitor = Main.layoutManager.primaryMonitor;
        const wideEnough = !monitor || monitor.width >= 1150;
        for (const button of this._menuButtons)
            button.visible = showApp && wideEnough;
        this._moveClock();
        this._calendar?.refresh();
        this._updateClock();
        if (this._statusBar)
            this._statusBar.refresh();
    }

    _buildLogoMenu() {
        const menu = this._logoButton.menu;
        menu.addAction('About This Computer',
            () => launchCommand('gnome-control-center system about'));
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addAction('System Settings…',
            () => launchCommand('gnome-control-center'));
        menu.addAction('Macify Settings…', () => this._openPreferences());
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addAction('Lock Screen', () => launchCommand('loginctl lock-session'));
        menu.addAction('Sleep', () => launchCommand('systemctl suspend'));
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addAction('Restart…', () => launchCommand('gnome-session-quit --reboot'));
        menu.addAction('Shut Down…', () => launchCommand('gnome-session-quit --power-off'));
        menu.addAction('Log Out…', () => launchCommand('gnome-session-quit --logout'));
    }

    _currentApp() {
        const tracker = Shell.WindowTracker.get_default();
        if (tracker.focus_app)
            return tracker.focus_app;
        const window = global.display.focus_window;
        return window ? tracker.get_window_app(window) : null;
    }

    _focusedWindow() {
        return global.display.focus_window || null;
    }

    _updateAppName() {
        if (this._destroyed)
            return;
        const app = this._currentApp();
        this._appLabel.set_text(app ? app.get_name() : 'Desktop');
    }

    _buildAppMenu() {
        const menu = this._appButton.menu;
        menu.removeAll();
        const app = this._currentApp();
        if (!app) {
            const item = menu.addAction('Desktop', () => {});
            if (item && typeof item.setSensitive === 'function')
                item.setSensitive(false);
            return;
        }
        menu.addAction(`Show ${app.get_name()}`, () => app.activate());
        if (app.can_open_new_window())
            menu.addAction('New Window', () => app.open_new_window(-1));
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addAction('Hide', () => {
            for (const window of app.get_windows()) {
                if (!window.is_skip_taskbar())
                    window.minimize();
            }
        });
        menu.addAction(`Quit ${app.get_name()}`, () => app.request_quit());
    }

    // GNOME apps do not publish a macOS-style menu bar, so these menus
    // offer the closest real actions: window/app actions for the focused
    // app, standard edit shortcuts sent to the focused window, and the
    // usual Go places. Nothing here is a dead label.
    _buildMenu(label, menu) {
        menu.removeAll();
        const app = this._currentApp();
        const win = this._focusedWindow();
        const sep = () => menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const action = (text, fn, sensitive = true) => {
            const item = menu.addAction(text, fn);
            if (!sensitive && item && typeof item.setSensitive === 'function')
                item.setSensitive(false);
            return item;
        };

        if (label === 'File') {
            action('New Tab', () => this._sendShortcut(Clutter.KEY_t, win), !!win);
            action('New Window', () => app && app.open_new_window(-1),
                !!(app && app.can_open_new_window()));
            sep();
            action('Home', () => this._openPlace(GLib.get_home_dir()));
            action('Downloads', () => this._openSpecial(
                GLib.UserDirectory.DIRECTORY_DOWNLOAD, 'Downloads'));
            action('Documents', () => this._openSpecial(
                GLib.UserDirectory.DIRECTORY_DOCUMENTS, 'Documents'));
            sep();
            action('Close Tab', () => this._sendShortcut(Clutter.KEY_w, win), !!win);
            action('Close Window', () => win && win.delete(global.get_current_time()),
                !!win);
            action(app ? `Quit ${app.get_name()}` : 'Quit',
                () => app && app.request_quit(), !!app);
        } else if (label === 'Edit') {
            action('Undo', () => this._sendShortcut(Clutter.KEY_z, win), !!win);
            action('Redo', () => this._sendShortcut(Clutter.KEY_y, win), !!win);
            sep();
            action('Cut', () => this._sendShortcut(Clutter.KEY_x, win), !!win);
            action('Copy', () => this._sendShortcut(Clutter.KEY_c, win), !!win);
            action('Paste', () => this._sendShortcut(Clutter.KEY_v, win), !!win);
            action('Select All', () => this._sendShortcut(Clutter.KEY_a, win), !!win);
            sep();
            action('Find…', () => this._sendShortcut(Clutter.KEY_f, win), !!win);
        } else if (label === 'View') {
            action(win && win.is_fullscreen() ? 'Exit Full Screen' : 'Enter Full Screen',
                () => {
                    if (!win)
                        return;
                    if (win.is_fullscreen())
                        win.unmake_fullscreen();
                    else
                        win.make_fullscreen();
                }, !!win);
            action(win && win.get_maximized() ? 'Restore' : 'Zoom',
                () => {
                    if (!win)
                        return;
                    if (win.get_maximized())
                        win.unmaximize(Meta.MaximizeFlags.BOTH);
                    else
                        win.maximize(Meta.MaximizeFlags.BOTH);
                }, !!win);
            sep();
            action('Zoom In', () => this._sendShortcut(Clutter.KEY_equal, win), !!win);
            action('Zoom Out', () => this._sendShortcut(Clutter.KEY_minus, win), !!win);
            action('Actual Size', () => this._sendShortcut(Clutter.KEY_0, win), !!win);
            sep();
            action('Activities', () => Main.overview.toggle());
            action('Show Applications', () => {
                if (typeof Main.overview.showApps === 'function')
                    Main.overview.showApps();
                else
                    Main.overview.show();
            });
            sep();
            action('Macify Settings…', () => this._openPreferences());
        } else if (label === 'Go') {
            action('Home', () => this._openPlace(GLib.get_home_dir()));
            action('Desktop', () => this._openSpecial(
                GLib.UserDirectory.DIRECTORY_DESKTOP, 'Desktop'));
            action('Downloads', () => this._openSpecial(
                GLib.UserDirectory.DIRECTORY_DOWNLOAD, 'Downloads'));
            action('Documents', () => this._openSpecial(
                GLib.UserDirectory.DIRECTORY_DOCUMENTS, 'Documents'));
            action('Pictures', () => this._openSpecial(
                GLib.UserDirectory.DIRECTORY_PICTURES, 'Pictures'));
            action('Music', () => this._openSpecial(
                GLib.UserDirectory.DIRECTORY_MUSIC, 'Music'));
            sep();
            action('Recent', () => launchUri('recent:///'));
            action('Trash', () => launchUri('trash:///'));
            sep();
            action('Applications', () => {
                if (typeof Main.overview.showApps === 'function')
                    Main.overview.showApps();
                else
                    Main.overview.show();
            });
        } else if (label === 'Window') {
            action('Minimize', () => win && win.minimize(), !!win);
            action(win && win.get_maximized() ? 'Restore' : 'Zoom',
                () => {
                    if (!win)
                        return;
                    if (win.get_maximized())
                        win.unmaximize(Meta.MaximizeFlags.BOTH);
                    else
                        win.maximize(Meta.MaximizeFlags.BOTH);
                }, !!win);
            action('Bring All to Front', () => {
                if (!app)
                    return;
                // Reverse order so the currently focused window, activated
                // last, stays in front.
                const wins = app.get_windows()
                    .filter(w => !w.is_skip_taskbar())
                    .reverse();
                for (const w of wins)
                    w.activate(global.get_current_time());
            }, !!app);
            const windows = app
                ? app.get_windows().filter(w => !w.is_skip_taskbar())
                : [];
            if (windows.length > 0) {
                sep();
                for (const w of windows) {
                    let title = w.get_title() || app.get_name();
                    if (title.length > 48)
                        title = `${title.slice(0, 47)}…`;
                    const item = action(title,
                        () => w.activate(global.get_current_time()));
                    if (item && typeof item.setOrnament === 'function' && w.has_focus())
                        item.setOrnament(PopupMenu.Ornament.CHECK);
                }
            }
            sep();
            action('Close Window', () => win && win.delete(global.get_current_time()),
                !!win);
        } else if (label === 'Help') {
            action('GNOME Help', () => launchCommand('yelp'));
            action('Keyboard Shortcuts',
                () => launchCommand('gnome-control-center keyboard'));
            sep();
            action('Macify Settings…', () => this._openPreferences());
            action('About This Computer',
                () => launchCommand('gnome-control-center system about'));
        }
    }

    _openPlace(path) {
        if (path)
            launchUri(GLib.filename_to_uri(path, null));
    }

    _openSpecial(directory, fallbackName) {
        const path = GLib.get_user_special_dir(directory) ||
            `${GLib.get_home_dir()}/${fallbackName}`;
        this._openPlace(path);
    }

    _sendShortcut(keyval, win) {
        // Send Ctrl+<key> to the window that was focused when the menu
        // was built, through a virtual keyboard device. The third
        // notify_keyval argument is a Clutter.KeyState (PRESSED/RELEASED),
        // not a modifier mask — passing CONTROL_MASK there meant the
        // Edit shortcuts never actually reached the app.
        //
        // The menu grab has to be released and keyboard focus returned
        // to the window first, so reactivate it and wait a beat before
        // injecting the keys; otherwise they land in the shell.
        if (this._shortcutSource)
            GLib.source_remove(this._shortcutSource);
        const target = win || this._focusedWindow();
        if (target) {
            try {
                target.activate(global.get_current_time());
            } catch (_e) {
                // Window may already be gone; keys go to whatever has focus.
            }
        }
        this._shortcutSource = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, 150, () => {
                this._shortcutSource = 0;
                if (this._destroyed)
                    return GLib.SOURCE_REMOVE;
                try {
                    const seat = Clutter.get_default_backend()
                        .get_default_seat();
                    if (!this._virtualKeyboard) {
                        this._virtualKeyboard = seat.create_virtual_device(
                            Clutter.InputDeviceType.KEYBOARD_DEVICE);
                    }
                    const device = this._virtualKeyboard;
                    const base = GLib.get_monotonic_time();
                    device.notify_keyval(base, Clutter.KEY_Control_L,
                        Clutter.KeyState.PRESSED);
                    device.notify_keyval(base + 1000, keyval,
                        Clutter.KeyState.PRESSED);
                    device.notify_keyval(base + 2000, keyval,
                        Clutter.KeyState.RELEASED);
                    device.notify_keyval(base + 3000, Clutter.KEY_Control_L,
                        Clutter.KeyState.RELEASED);
                } catch (e) {
                    log(`Macify: could not send shortcut: ${e.message}`);
                }
                return GLib.SOURCE_REMOVE;
            });
    }

    _moveClock() {
        if (!this._clockContainer || !this._clockParent)
            return;
        const rightBox = Main.panel._rightBox;
        const currentParent = this._clockContainer.get_parent();
        if (this._settings.get_boolean('clock-on-right')) {
            // Far right, after Macify's status icons, like macOS.
            if (currentParent !== rightBox) {
                if (currentParent)
                    currentParent.remove_child(this._clockContainer);
                rightBox.add_child(this._clockContainer);
            }
        } else if (currentParent !== this._clockParent) {
            currentParent.remove_child(this._clockContainer);
            const index = Math.min(
                Math.max(0, this._clockIndex),
                this._clockParent.get_children().length);
            this._clockParent.insert_child_at_index(this._clockContainer, index);
        }
        if (this._statusBar)
            this._statusBar.orderRightBox();
    }

    _restoreClock() {
        if (!this._clockContainer || !this._clockParent)
            return;
        const currentParent = this._clockContainer.get_parent();
        if (currentParent && currentParent !== this._clockParent) {
            currentParent.remove_child(this._clockContainer);
            const index = Math.min(
                Math.max(0, this._clockIndex),
                this._clockParent.get_children().length);
            this._clockParent.insert_child_at_index(this._clockContainer, index);
        }
    }

    _updateClock() {
        if (!this._clockLabel || this._updatingClock || this._destroyed)
            return;
        // Mac format, e.g. "Wed Dec 23  4:39 PM".
        const format = this._settings.get_string('clock-format') ||
            '%a %b %-d  %-I:%M %p';
        try {
            const text = GLib.DateTime.new_now_local().format(format);
            if (text && this._clockLabel.get_text() !== text) {
                this._updatingClock = true;
                this._clockLabel.set_text(text);
                this._updatingClock = false;
            }
        } catch (e) {
            this._updatingClock = false;
            log(`Macify: invalid clock format: ${e.message}`);
        }
    }

    destroy() {
        this._calendar?.destroy();
        this._destroyed = true;
        this._signals.disconnectAll();
        if (this._clockSource)
            GLib.source_remove(this._clockSource);
        if (this._rebuildSource)
            GLib.source_remove(this._rebuildSource);
        if (this._shortcutSource)
            GLib.source_remove(this._shortcutSource);
        if (this._statusBar) {
            // Restores the original status indicators it hid.
            this._statusBar.destroy();
            this._statusBar = null;
        }
        this._restoreClock();
        if (this._clockLabel)
            this._clockLabel.remove_style_class_name('macify-clock-label');
        if (this._activities)
            this._activities.visible = this._activitiesWasVisible;
        this._panel.remove_effect_by_name('macify-blur');
        this._panel.remove_style_class_name('macify-panel');
        this._panel.remove_style_class_name('macify-panel-light');
        this._panel.set_style(this._originalPanelStyle);
        this._panelBox.set_height(this._originalPanelBoxHeight);
        this._panel.margin_top = this._originalMargins.top;
        this._panel.margin_left = this._originalMargins.left;
        this._panel.margin_right = this._originalMargins.right;
        for (const button of this._menuButtons)
            button.destroy();
        this._menuButtons = [];
        this._menuEntries = [];
        this._logoButton.destroy();
        this._appButton.destroy();
    }
}
