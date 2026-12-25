import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {
    SignalBag, animationDuration, applyBlur, clamp, dockGlassStyle, launchUri,
} from './utils.js';

export class MacifyDock {
    constructor(settings) {
        this._settings = settings;
        this._signals = new SignalBag();
        this._items = [];
        this._hidden = false;
        this._menu = null;
        this._menuManager = null;
        this._rebuildSource = 0;
        this._visibilitySource = 0;
        this._bounceSources = [];
        this._tooltipSource = 0;
        this._tooltipItem = null;
        this._launching = new Set();
        this._drag = null;
        this._suppressClickUntil = 0;
        this._destroyed = false;

        this.actor = new St.Widget({
            style_class: 'macify-dock',
            reactive: true,
            track_hover: true,
            clip_to_allocation: false,
            layout_manager: new Clutter.BinLayout(),
        });
        this._background = new St.Widget({
            style_class: 'macify-glass-bg',
            x_expand: true,
            y_expand: true,
            reactive: false,
        });
        this._content = new St.BoxLayout({
            style_class: 'macify-dock-content',
            reactive: true,
            clip_to_allocation: false,
        });
        this.actor.add_child(this._background);
        this.actor.add_child(this._content);
        this._menuManager = new PopupMenu.PopupMenuManager(this.actor);

        this._edge = new St.Widget({
            style_class: 'macify-dock-edge',
            reactive: true,
            track_hover: true,
        });
        this._tooltip = new St.Label({
            style_class: 'macify-tooltip',
            opacity: 0,
            reactive: false,
        });
        this._tooltip.hide();

        Main.layoutManager.addChrome(this.actor, {
            affectsStruts: false,
            trackFullscreen: true,
        });
        Main.layoutManager.addChrome(this._edge, {
            affectsStruts: false,
            trackFullscreen: true,
        });
        Main.uiGroup.add_child(this._tooltip);

        this._overviewDash = null;
        try {
            this._overviewDash = Main.overview.dash || null;
            if (this._overviewDash)
                this._overviewDash.hide();
        } catch (e) {
            log(`Macify: could not hide overview dash: ${e.message}`);
        }

        const favorites = AppFavorites.getAppFavorites();
        const appSystem = Shell.AppSystem.get_default();
        this._signals.connect(favorites, 'changed', () => this._queueRebuild());
        this._signals.connect(appSystem, 'app-state-changed', () => this._queueRebuild());
        this._signals.connect(appSystem, 'installed-changed', () => this._queueRebuild());
        this._signals.connect(Main.layoutManager, 'monitors-changed', () => this.refresh());
        this._signals.connect(Main.overview, 'showing', () => this._updateVisibility());
        this._signals.connect(Main.overview, 'hiding', () => this._updateVisibility());
        this._signals.connect(this.actor, 'motion-event', (_actor, event) => {
            this._magnify(event);
            return Clutter.EVENT_PROPAGATE;
        });
        this._signals.connect(this.actor, 'notify::hover', () => {
            if (!this.actor.hover) {
                this._resetMagnification();
                this._hideTooltip();
            }
            this._updateVisibility();
        });
        this._signals.connect(this._edge, 'notify::hover', () => this._updateVisibility());
        this._signals.connect(this.actor, 'scroll-event', (_actor, event) => {
            const direction = event.get_scroll_direction();
            const manager = global.workspace_manager;
            const active = manager.get_active_workspace_index();
            let next = active;
            if (direction === Clutter.ScrollDirection.DOWN ||
                direction === Clutter.ScrollDirection.RIGHT)
                next = Math.min(active + 1, manager.get_n_workspaces() - 1);
            else if (direction === Clutter.ScrollDirection.UP ||
                     direction === Clutter.ScrollDirection.LEFT)
                next = Math.max(active - 1, 0);
            if (next !== active) {
                manager.get_workspace_by_index(next)
                    .activate(global.get_current_time());
            }
            return Clutter.EVENT_STOP;
        });

        this.refresh();
        this._visibilitySource = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 180, () => {
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            this._updateVisibility();
            return GLib.SOURCE_CONTINUE;
        });
    }

    refresh() {
        if (this._destroyed)
            return;
        // Reference macOS Dock corners: soft, never pill-like.
        const radius = clamp(this._settings.get_int('dock-radius'), 0, 22);
        this._background.set_style(dockGlassStyle(this._settings, radius));
        // Neutral-bright blur, like the reference macOS Dock: the
        // wallpaper tints the frosted glass gently instead of greying it.
        applyBlur(this._background, this._settings.get_int('blur-radius'), 1.0);
        const vertical = this._settings.get_string('dock-position') !== 'bottom';
        this._content.orientation = vertical
            ? Clutter.Orientation.VERTICAL
            : Clutter.Orientation.HORIZONTAL;
        const iconSize = this._settings.get_int('dock-icon-size');
        const pad = clamp(this._settings.get_int('dock-padding'), 0, 24);
        const spacing = clamp(this._settings.get_int('dock-spacing'), 0, 20);
        this._content.set_style(
            `padding: ${pad}px; spacing: ${spacing}px;`);
        const signature = JSON.stringify([
            iconSize,
            pad,
            spacing,
            this._settings.get_string('dock-position'),
            this._settings.get_boolean('show-downloads'),
            this._settings.get_boolean('show-trash'),
            this._settings.get_boolean('show-apps-button'),
        ]);
        if (signature === this._lastSignature && this._items.length > 0) {
            this._position();
            this._updateVisibility(true);
            return;
        }
        this._lastSignature = signature;
        this._rebuild();
    }

    _queueRebuild() {
        if (this._rebuildSource)
            return;
        this._rebuildSource = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
            this._rebuildSource = 0;
            if (!this._destroyed)
                this._rebuild();
            return GLib.SOURCE_REMOVE;
        });
    }

    _rebuild() {
        this._cancelDragWatch();
        this._closeMenu();
        this._hideTooltip();
        this._content.destroy_all_children();
        this._items = [];

        const favorites = AppFavorites.getAppFavorites().getFavorites();
        const favoriteIds = new Set(favorites.map(app => app.get_id()));
        const running = Shell.AppSystem.get_default().get_running()
            .filter(app => !favoriteIds.has(app.get_id()))
            .filter(app => app.get_windows().some(w => !w.is_skip_taskbar()));

        const specialCount =
            (this._settings.get_boolean('show-downloads') ? 1 : 0) +
            (this._settings.get_boolean('show-trash') ? 1 : 0) +
            (this._settings.get_boolean('show-apps-button') ? 1 : 0);
        const separatorCount =
            ((running.length > 0 && favorites.length > 0) ? 1 : 0) +
            ((specialCount > 0 && (favorites.length > 0 || running.length > 0)) ? 1 : 0);
        this._effectiveIconSize = this._fitIconSize(
            favorites.length + running.length + specialCount, separatorCount);

        for (const app of favorites)
            this._addAppItem(app);
        if (running.length > 0 && favorites.length > 0)
            this._addSeparator();
        for (const app of running)
            this._addAppItem(app);

        const showDownloads = this._settings.get_boolean('show-downloads');
        const showTrash = this._settings.get_boolean('show-trash');
        const showApps = this._settings.get_boolean('show-apps-button');
        if ((showDownloads || showTrash || showApps) &&
            (favorites.length > 0 || running.length > 0))
            this._addSeparator();
        if (showDownloads) {
            this._addSpecialItem('Downloads', 'folder-download', () => {
                const path = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD) ||
                    `${GLib.get_home_dir()}/Downloads`;
                launchUri(GLib.filename_to_uri(path, null));
            });
        }
        if (showTrash)
            this._addSpecialItem('Trash', 'user-trash', () => launchUri('trash:///'));
        if (showApps) {
            this._addSpecialItem('Applications', 'view-app-grid-symbolic', () => {
                if (Main.overview.visible)
                    Main.overview.hide();
                else if (typeof Main.overview.showApps === 'function')
                    Main.overview.showApps();
                else
                    Main.overview.show();
            });
        }

        this.actor.set_size(-1, -1);
        this._content.set_size(-1, -1);
        this._background.set_size(-1, -1);
        this.actor.queue_relayout();
        this._content.queue_relayout();
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            if (!this._destroyed) {
                this._position();
                this._updateVisibility(true);
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40, () => {
                    if (!this._destroyed) {
                        this._position();
                        this._updateVisibility(true);
                    }
                    return GLib.SOURCE_REMOVE;
                });
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _fitIconSize(itemCount, separatorCount) {
        const wanted = this._settings.get_int('dock-icon-size');
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor || itemCount === 0)
            return wanted;
        const vertical = this._settings.get_string('dock-position') !== 'bottom';
        const available = (vertical ? monitor.height : monitor.width) - 32;
        const pad = clamp(this._settings.get_int('dock-padding'), 0, 24);
        const spacing = clamp(this._settings.get_int('dock-spacing'), 0, 20);
        // Content padding + separator (1px + 5px margins each side) +
        // item spacing between children + per-item button padding.
        const fixed = pad * 2 + separatorCount * 11 +
            Math.max(0, itemCount + separatorCount - 1) * spacing +
            itemCount * (vertical ? 12 : 8);
        const maxIcon = Math.floor((available - fixed) / itemCount);
        return Math.max(28, Math.min(wanted, maxIcon));
    }

    _iconSize() {
        return this._effectiveIconSize || this._settings.get_int('dock-icon-size');
    }

    _addSeparator() {
        const iconSize = this._iconSize();
        const vertical = this._settings.get_string('dock-position') !== 'bottom';
        const separator = new St.Widget({
            style_class: 'macify-dock-separator',
            style: vertical
                ? `width: ${Math.round(iconSize * 0.72)}px; height: 1px; margin: 5px 0;`
                : `width: 1px; height: ${Math.round(iconSize * 0.72)}px; margin: 0 5px;`,
            y_align: Clutter.ActorAlign.CENTER,
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._content.add_child(separator);
    }

    _makeItem(name, iconActor, running) {
        const iconSize = this._iconSize();
        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'macify-dock-item-box',
        });
        const iconBin = new St.Bin({
            child: iconActor,
            width: iconSize,
            height: iconSize,
            clip_to_allocation: false,
            x_align: Clutter.ActorAlign.CENTER,
        });
        iconActor.set_pivot_point(0.5, 0.5);
        const dots = new St.BoxLayout({
            style_class: 'macify-dock-dots',
            height: 4,
            x_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(iconBin);
        box.add_child(dots);
        this._setDots(dots, running ? 1 : 0);

        const button = new St.Button({
            style_class: 'macify-dock-item',
            child: box,
            width: iconSize + 8,
            height: iconSize + 12,
            reactive: true,
            track_hover: true,
            can_focus: true,
            clip_to_allocation: false,
        });
        const item = {name, button, icon: iconActor, dots, app: null};
        button.connect('notify::hover', () => {
            if (button.hover)
                this._queueTooltip(item);
            else
                this._hideTooltip();
        });
        button.connect('button-press-event', (_actor, event) => {
            if (event.get_button() === 1) {
                const scale = Math.max(0.9, item.icon.scale_x * 0.92);
                item.icon.ease({
                    scale_x: scale,
                    scale_y: scale,
                    duration: 80,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            }
            return Clutter.EVENT_PROPAGATE;
        });
        button.connect('button-release-event', (_actor, event) => {
            if (event.get_button() === 1) {
                if (this._settings.get_int('dock-magnification') > 101)
                    this._magnify(event);
                else
                    this._resetMagnification();
            }
            return Clutter.EVENT_PROPAGATE;
        });
        button.connect('motion-event', (_actor, event) => {
            this._magnify(event);
            return Clutter.EVENT_PROPAGATE;
        });
        this._content.add_child(button);
        this._items.push(item);
        return item;
    }

    _setDots(dots, count) {
        dots.destroy_all_children();
        // At most five, so the row stays within the icon width.
        for (let i = 0; i < Math.min(count, 5); i++) {
            dots.add_child(new St.Widget({
                style_class: 'macify-dock-dot',
                width: 4,
                height: 4,
                opacity: 230,
            }));
        }
    }

    _addAppItem(app) {
        const iconSize = this._iconSize();
        const running = app.get_state() !== Shell.AppState.STOPPED;
        const item = this._makeItem(
            app.get_name(), app.create_icon_texture(iconSize), running);
        item.app = app;

        // One dot per open window, updated as windows open and close.
        const updateDots = () => {
            const count = app.get_windows().filter(w => !w.is_skip_taskbar()).length;
            this._setDots(item.dots,
                app.get_state() !== Shell.AppState.STOPPED ? Math.max(1, count) : 0);
        };
        const windowsId = app.connect('windows-changed', updateDots);
        item.button.connect('destroy', () => app.disconnect(windowsId));
        updateDots();

        item.button.connect('clicked', () => {
            if (this._longPressed)
                return;
            if (Date.now() < this._suppressClickUntil)
                return;
            this._activateApp(app, item);
        });
        item.button.connect('button-press-event', (_actor, event) => {
            if (event.get_button() === 1) {
                this._longPressed = false;
                this._beginDragWatch(item, event);
                this._watchLongPress(app, item);
            }
            if (event.get_button() === 3) {
                this._openAppMenu(app, item);
                return Clutter.EVENT_STOP;
            }
            if (event.get_button() === 2 && app.can_open_new_window()) {
                app.open_new_window(-1);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _addSpecialItem(name, iconName, action) {
        const iconSize = this._iconSize();
        const icon = new St.Icon({icon_name: iconName, icon_size: iconSize});
        const item = this._makeItem(name, icon, false);
        item.button.connect('clicked', action);
    }

    // Drag to reorder: press an app icon and move it along the Dock.
    // A blue insertion line shows where it will land. Favorites keep
    // their new order permanently (stored in GNOME's favorite-apps);
    // dragging a running app left of the separator pins it there.
    _beginDragWatch(item, event) {
        this._cancelDragWatch();
        const [startX, startY] = event.get_coords();
        const drag = {
            item,
            startX,
            startY,
            active: false,
            clone: null,
            indicator: null,
            targetIndex: null,
            handlerId: 0,
        };
        this._drag = drag;
        drag.handlerId = global.stage.connect('captured-event',
            (_stage, stageEvent) => {
                const type = stageEvent.type();
                if (type === Clutter.EventType.MOTION)
                    return this._dragMotion(stageEvent);
                if (type === Clutter.EventType.BUTTON_RELEASE)
                    return this._endDrag(stageEvent);
                return Clutter.EVENT_PROPAGATE;
            });
    }

    // Holding an app icon shows thumbnails of all its windows. The timer
    // lives on the drag watch, so release or dragging cancels it.
    _watchLongPress(app, item) {
        const drag = this._drag;
        drag.longPress = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 450, () => {
            drag.longPress = 0;
            const windows = app.get_windows().filter(w => !w.is_skip_taskbar());
            if (windows.length < 2)
                return GLib.SOURCE_REMOVE;
            this._longPressed = true;
            this._cancelDragWatch();
            this._hideTooltip();
            this._resetMagnification();
            this._openWindowPreviews(windows, item);
            return GLib.SOURCE_REMOVE;
        });
    }

    _openWindowPreviews(windows, item) {
        this._closeMenu();
        const position = this._settings.get_string('dock-position');
        const side = position === 'left'
            ? St.Side.LEFT
            : position === 'right' ? St.Side.RIGHT : St.Side.BOTTOM;
        this._menu = new PopupMenu.PopupMenu(item.button, 0.5, side);
        this._menu.actor.add_style_class_name('macify-menu');
        Main.uiGroup.add_child(this._menu.actor);
        this._menuManager.addMenu(this._menu);

        const holder = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        const column = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'macify-previews',
        });
        const monitor = Main.layoutManager.primaryMonitor;
        const perRow = Math.max(1, Math.min(4, Math.floor((monitor.width - 100) / 220)));
        let row = null;
        windows.forEach((window, index) => {
            const source = window.get_compositor_private();
            if (!source)
                return;
            if (!row || index % perRow === 0) {
                row = new St.BoxLayout({style_class: 'macify-previews'});
                column.add_child(row);
            }
            const scale = Math.min(1, 180 / source.width, 120 / source.height);
            const card = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL});
            const frame = new St.Bin({width: 180, height: 120});
            frame.set_child(new Clutter.Clone({
                source,
                width: Math.round(source.width * scale),
                height: Math.round(source.height * scale),
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            const title = new St.Label({
                text: window.get_title() ?? '',
                style_class: 'macify-preview-title',
                width: 180,
            });
            title.clutter_text.ellipsize = 3; // Pango.EllipsizeMode.END
            card.add_child(frame);
            card.add_child(title);
            const button = new St.Button({
                style_class: 'macify-preview',
                can_focus: true,
                child: card,
            });
            button.connect('clicked', () => {
                this._menu.close();
                Main.activateWindow(window);
            });
            row.add_child(button);
        });
        holder.add_child(column);
        this._menu.addMenuItem(holder);
        this._menu.open();
        this._updateVisibility();
    }

    _cancelDragWatch() {
        const drag = this._drag;
        if (!drag)
            return;
        if (drag.longPress) {
            GLib.source_remove(drag.longPress);
            drag.longPress = 0;
        }
        if (drag.handlerId)
            global.stage.disconnect(drag.handlerId);
        if (drag.clone)
            drag.clone.destroy();
        if (drag.indicator)
            drag.indicator.destroy();
        if (drag.item.button.get_parent())
            drag.item.button.opacity = 255;
        this._drag = null;
    }

    _dragMotion(event) {
        const drag = this._drag;
        if (!drag)
            return Clutter.EVENT_PROPAGATE;
        const [x, y] = event.get_coords();
        if (!drag.active) {
            if (Math.hypot(x - drag.startX, y - drag.startY) < 7)
                return Clutter.EVENT_PROPAGATE;
            drag.active = true;
            if (drag.longPress) {
                GLib.source_remove(drag.longPress);
                drag.longPress = 0;
            }
            this._hideTooltip();
            this._closeMenu();
            this._resetMagnification();
            const iconSize = this._iconSize();
            drag.clone = drag.item.app.create_icon_texture(iconSize);
            drag.clone.opacity = 235;
            Main.uiGroup.add_child(drag.clone);
            drag.indicator = new St.Widget({
                style_class: 'macify-dock-drop-indicator',
                reactive: false,
            });
            Main.uiGroup.add_child(drag.indicator);
            drag.item.button.opacity = 110;
        }
        const iconSize = this._iconSize();
        drag.clone.set_position(
            Math.round(x - iconSize / 2), Math.round(y - iconSize / 2));
        drag.targetIndex = this._dropTargetIndex(x, y);
        this._positionDropIndicator(drag.targetIndex);
        return Clutter.EVENT_STOP;
    }

    _appItems() {
        return this._items.filter(item => item.app);
    }

    _dropTargetIndex(pointerX, pointerY) {
        const vertical = this._settings.get_string('dock-position') !== 'bottom';
        let index = 0;
        for (const item of this._appItems()) {
            const [x, y] = item.button.get_transformed_position();
            const center = vertical
                ? y + item.button.height / 2
                : x + item.button.width / 2;
            if ((vertical ? pointerY : pointerX) > center)
                index++;
        }
        return index;
    }

    _positionDropIndicator(index) {
        const drag = this._drag;
        if (!drag || !drag.indicator)
            return;
        const appItems = this._appItems();
        if (appItems.length === 0)
            return;
        const vertical = this._settings.get_string('dock-position') !== 'bottom';
        const iconSize = this._iconSize();
        const clamped = clamp(index, 0, appItems.length);
        let x;
        let y;
        if (clamped < appItems.length) {
            [x, y] = appItems[clamped].button.get_transformed_position();
            if (vertical)
                y -= 3;
            else
                x -= 3;
        } else {
            const last = appItems[appItems.length - 1].button;
            [x, y] = last.get_transformed_position();
            if (vertical)
                y += last.height;
            else
                x += last.width;
        }
        if (vertical) {
            drag.indicator.set_size(iconSize, 3);
            drag.indicator.set_position(
                Math.round(this._baseX + (this._dockWidth - iconSize) / 2),
                Math.round(y));
        } else {
            drag.indicator.set_size(3, iconSize);
            drag.indicator.set_position(
                Math.round(x),
                Math.round(this._baseY + (this._dockHeight - iconSize) / 2));
        }
    }

    _endDrag(_event) {
        const drag = this._drag;
        if (!drag)
            return Clutter.EVENT_PROPAGATE;
        const {item, active, targetIndex} = drag;
        this._cancelDragWatch();
        if (!active)
            return Clutter.EVENT_PROPAGATE;
        // The release must not also count as a click on the app.
        this._suppressClickUntil = Date.now() + 400;
        if (targetIndex !== null)
            this._reorderDragged(item.app, targetIndex);
        this._resetMagnification();
        return Clutter.EVENT_STOP;
    }

    _reorderDragged(app, targetIndex) {
        const appId = app.get_id();
        const shellSettings = new Gio.Settings({schema_id: 'org.gnome.shell'});
        const favoriteIds = shellSettings.get_strv('favorite-apps');
        const oldIndex = favoriteIds.indexOf(appId);
        if (oldIndex >= 0) {
            let newIndex = clamp(targetIndex, 0, favoriteIds.length);
            if (newIndex > oldIndex)
                newIndex--;
            if (newIndex === oldIndex)
                return;
            favoriteIds.splice(oldIndex, 1);
            favoriteIds.splice(newIndex, 0, appId);
            shellSettings.set_strv('favorite-apps', favoriteIds);
        } else if (targetIndex <= favoriteIds.length) {
            // Running app dropped among the favorites: pin it there.
            favoriteIds.splice(clamp(targetIndex, 0, favoriteIds.length), 0, appId);
            shellSettings.set_strv('favorite-apps', favoriteIds);
        }
        // Dropped back among the running apps: stays temporary, as before.
    }

    _activateApp(app, item) {
        const windows = app.get_windows().filter(w => !w.is_skip_taskbar());
        if (windows.length === 0) {
            this._launching.add(app.get_id());
            this._bounce(item);
            app.activate();
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 5000, () => {
                this._launching.delete(app.get_id());
                return GLib.SOURCE_REMOVE;
            });
            return;
        }
        const focused = windows.find(w => w.has_focus() && !w.minimized);
        if (focused)
            focused.minimize();
        else
            windows[0].activate(global.get_current_time());
    }

    _openAppMenu(app, item) {
        this._closeMenu();
        const position = this._settings.get_string('dock-position');
        const side = position === 'left'
            ? St.Side.LEFT
            : position === 'right' ? St.Side.RIGHT : St.Side.BOTTOM;
        this._menu = new PopupMenu.PopupMenu(item.button, 0.5, side);
        this._menu.actor.add_style_class_name('macify-menu');
        Main.uiGroup.add_child(this._menu.actor);
        this._menuManager.addMenu(this._menu);

        const running = app.get_state() !== Shell.AppState.STOPPED;
        this._menu.addAction(running ? 'Show' : 'Open', () => this._activateApp(app, item));
        if (app.can_open_new_window())
            this._menu.addAction('New Window', () => app.open_new_window(-1));
        this._menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const favorites = AppFavorites.getAppFavorites();
        const isFavorite = favorites.isFavorite(app.get_id());
        this._menu.addAction(isFavorite ? 'Remove from Dock' : 'Keep in Dock', () => {
            if (isFavorite)
                favorites.removeFavorite(app.get_id());
            else
                favorites.addFavorite(app.get_id());
        });
        if (running) {
            this._menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            this._menu.addAction('Quit', () => app.request_quit());
        }
        this._menu.open();
        this._updateVisibility();
    }

    _closeMenu() {
        if (this._menu) {
            this._menu.destroy();
            this._menu = null;
        }
    }

    _bounce(item) {
        const vertical = this._settings.get_string('dock-position') !== 'bottom';
        const property = vertical ? 'translation_x' : 'translation_y';
        const distance = this._settings.get_string('dock-position') === 'right' ? 9 : -9;
        let step = 0;
        const tick = () => {
            if (this._destroyed || !item.icon.get_parent())
                return GLib.SOURCE_REMOVE;
            item.icon.ease({
                [property]: step % 2 === 0 ? distance : 0,
                duration: animationDuration(this._settings, 170),
                mode: step % 2 === 0
                    ? Clutter.AnimationMode.EASE_OUT_CUBIC
                    : Clutter.AnimationMode.EASE_IN_QUAD,
            });
            step++;
            return step < 6 ? GLib.SOURCE_CONTINUE : GLib.SOURCE_REMOVE;
        };
        tick();
        this._bounceSources.push(
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 180, tick));
    }

    _magnify(event) {
        if (this._drag && this._drag.active)
            return;
        const maxScale = this._settings.get_int('dock-magnification') / 100;
        if (maxScale <= 1.01)
            return;
        const [pointerX, pointerY] = event.get_coords();
        const iconSize = this._iconSize();
        const vertical = this._settings.get_string('dock-position') !== 'bottom';
        for (const item of this._items) {
            const [x, y] = item.icon.get_transformed_position();
            const center = vertical ? y + iconSize / 2 : x + iconSize / 2;
            const pointer = vertical ? pointerY : pointerX;
            const distance = Math.abs(pointer - center);
            const influence = Math.exp(-((distance / (iconSize * 1.18)) ** 2));
            const scale = 1 + (maxScale - 1) * influence;
            const lift = (scale - 1) * iconSize * 0.5;
            const position = this._settings.get_string('dock-position');
            item.icon.ease({
                scale_x: scale,
                scale_y: scale,
                translation_x: position === 'left' ? lift
                    : position === 'right' ? -lift : 0,
                translation_y: position === 'bottom' ? -lift : 0,
                duration: animationDuration(this._settings, 150),
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        }
    }

    _resetMagnification() {
        for (const item of this._items) {
            item.icon.ease({
                scale_x: 1,
                scale_y: 1,
                translation_x: 0,
                translation_y: 0,
                duration: animationDuration(this._settings, 190),
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        }
    }

    _queueTooltip(item) {
        this._cancelTooltip();
        this._tooltipItem = item;
        this._tooltipSource = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 320, () => {
            this._tooltipSource = 0;
            if (!this._destroyed && this._tooltipItem === item && item.button.hover)
                this._showTooltip(item);
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelTooltip() {
        if (this._tooltipSource) {
            GLib.source_remove(this._tooltipSource);
            this._tooltipSource = 0;
        }
        this._tooltipItem = null;
    }

    _showTooltip(item) {
        this._tooltip.set_text(item.name);
        this._tooltip.show();
        const [x, y] = item.button.get_transformed_position();
        const [, tooltipWidth] = this._tooltip.get_preferred_width(-1);
        const [, tooltipHeight] = this._tooltip.get_preferred_height(-1);
        const position = this._settings.get_string('dock-position');
        let tooltipX = x + item.button.width / 2 - tooltipWidth / 2;
        let tooltipY = y - tooltipHeight - 10;
        if (position === 'left') {
            tooltipX = x + item.button.width + 10;
            tooltipY = y + item.button.height / 2 - tooltipHeight / 2;
        } else if (position === 'right') {
            tooltipX = x - tooltipWidth - 10;
            tooltipY = y + item.button.height / 2 - tooltipHeight / 2;
        }
        this._tooltip.set_position(Math.round(tooltipX), Math.round(tooltipY));
        this._tooltip.remove_all_transitions();
        this._tooltip.opacity = 0;
        this._tooltip.ease({
            opacity: 255,
            duration: 140,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    _hideTooltip() {
        this._cancelTooltip();
        if (!this._tooltip)
            return;
        this._tooltip.remove_all_transitions();
        this._tooltip.opacity = 0;
        this._tooltip.hide();
    }

    _position() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        const [, width] = this._content.get_preferred_width(-1);
        const [, height] = this._content.get_preferred_height(-1);
        const margin = this._settings.get_int('dock-margin');
        const position = this._settings.get_string('dock-position');
        this._dockWidth = width;
        this._dockHeight = height;

        if (position === 'left') {
            this._baseX = monitor.x + margin;
            this._baseY = monitor.y + Math.round((monitor.height - height) / 2);
            this._edge.set_position(monitor.x, this._baseY);
            this._edge.set_size(3, height);
        } else if (position === 'right') {
            this._baseX = monitor.x + monitor.width - width - margin;
            this._baseY = monitor.y + Math.round((monitor.height - height) / 2);
            this._edge.set_position(monitor.x + monitor.width - 3, this._baseY);
            this._edge.set_size(3, height);
        } else {
            this._baseX = monitor.x + Math.round((monitor.width - width) / 2);
            this._baseY = monitor.y + monitor.height - height - margin;
            this._edge.set_position(this._baseX, monitor.y + monitor.height - 3);
            this._edge.set_size(width, 3);
        }
        this.actor.set_position(this._baseX, this._baseY);
        this.actor.set_size(width, height);
        this._content.set_size(width, height);
        this._background.set_size(width, height);
    }

    _windowOverlapsDock() {
        if (this._baseX === undefined)
            return false;
        const workspace = global.workspace_manager.get_active_workspace();
        if (!workspace)
            return false;
        const dockRect = {
            x: this._baseX,
            y: this._baseY,
            width: this._dockWidth,
            height: this._dockHeight,
        };
        return workspace.list_windows().some(window => {
            if (window.minimized || window.is_skip_taskbar() ||
                window.get_window_type() !== Meta.WindowType.NORMAL)
                return false;
            const rect = window.get_frame_rect();
            return rect.x < dockRect.x + dockRect.width &&
                rect.x + rect.width > dockRect.x &&
                rect.y < dockRect.y + dockRect.height &&
                rect.y + rect.height > dockRect.y;
        });
    }

    _updateVisibility(force = false) {
        if (this._destroyed || this._baseX === undefined)
            return;
        const monitor = Main.layoutManager.primaryMonitor;
        const mode = this._settings.get_string('dock-autohide');
        const hovering = this.actor.hover || this._edge.hover ||
            (this._menu && this._menu.isOpen);
        let shouldHide = false;
        if (!hovering && !Main.overview.visible) {
            if (monitor && monitor.inFullscreen)
                shouldHide = true;
            else if (mode === 'autohide')
                shouldHide = true;
            else if (mode === 'intellihide')
                shouldHide = this._windowOverlapsDock();
        }
        if (!force && shouldHide === this._hidden)
            return;
        this._hidden = shouldHide;

        const margin = this._settings.get_int('dock-margin');
        const position = this._settings.get_string('dock-position');
        let translationX = 0;
        let translationY = 0;
        if (shouldHide) {
            if (position === 'left')
                translationX = -(this._dockWidth + margin - 2);
            else if (position === 'right')
                translationX = this._dockWidth + margin - 2;
            else
                translationY = this._dockHeight + margin - 2;
        }
        this.actor.ease({
            translation_x: translationX,
            translation_y: translationY,
            opacity: shouldHide ? 0 : 255,
            duration: animationDuration(this._settings, shouldHide ? 240 : 150),
            mode: shouldHide
                ? Clutter.AnimationMode.EASE_IN_OUT_CUBIC
                : Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    destroy() {
        this._destroyed = true;
        this._cancelDragWatch();
        this._signals.disconnectAll();
        if (this._rebuildSource)
            GLib.source_remove(this._rebuildSource);
        if (this._visibilitySource)
            GLib.source_remove(this._visibilitySource);
        this._cancelTooltip();
        for (const source of this._bounceSources) {
            try {
                GLib.source_remove(source);
            } catch (_e) {}
        }
        this._closeMenu();
        if (this._overviewDash) {
            try {
                this._overviewDash.show();
            } catch (_e) {}
            this._overviewDash = null;
        }
        Main.layoutManager.removeChrome(this.actor);
        Main.layoutManager.removeChrome(this._edge);
        this.actor.destroy();
        this._edge.destroy();
        this._tooltip.destroy();
    }
}
