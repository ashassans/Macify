import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {SignalBag, isDark, launchCommand} from './utils.js';

// Mac-style calendar with a big live clock. Left click on the TopBar
// clock opens it; right click still opens GNOME's own panel
// (notifications and events).
export class MacifyCalendar {
    constructor(settings, dateMenu) {
        this._settings = settings;
        this._signals = new SignalBag();
        this._timer = 0;
        this._offset = 0;

        this._menu = new PopupMenu.PopupMenu(dateMenu, 0.5, St.Side.TOP);
        this._menu.actor.add_style_class_name('panel-menu');
        this._menu.actor.add_style_class_name('macify-glass-menu');
        Main.uiGroup.add_child(this._menu.actor);
        this._menu.actor.hide();
        Main.panel.menuManager.addMenu(this._menu);
        this._build();

        this._signals.connect(dateMenu, 'captured-event', (_actor, event) => {
            if (!settings.get_boolean('enable-mac-calendar'))
                return Clutter.EVENT_PROPAGATE;
            const type = event.type();
            const left = type === Clutter.EventType.BUTTON_PRESS && event.get_button() === 1;
            if (!left && type !== Clutter.EventType.TOUCH_BEGIN)
                return Clutter.EVENT_PROPAGATE;
            this._menu.toggle();
            return Clutter.EVENT_STOP;
        });
        this._signals.connect(this._menu, 'open-state-changed', (_menu, open) => {
            this._stopTimer();
            if (!open)
                return;
            this._offset = 0;
            this._tick();
            this._drawMonth();
            this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
                this._tick();
                return GLib.SOURCE_CONTINUE;
            });
        });
        this.refresh();
    }

    _build() {
        const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'macify-cal',
        });
        this._time = new St.Label({style_class: 'macify-cal-time'});
        this._date = new St.Label({style_class: 'macify-cal-date'});
        box.add_child(this._time);
        box.add_child(this._date);

        const header = new St.BoxLayout({style_class: 'macify-cal-header'});
        this._month = new St.Label({
            style_class: 'macify-cal-month',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(this._month);
        const nav = (label, onClick) => {
            const button = new St.Button({label, style_class: 'macify-cal-nav', can_focus: true});
            button.connect('clicked', () => {
                onClick();
                this._drawMonth();
            });
            header.add_child(button);
        };
        nav('‹', () => this._offset--);
        nav('●', () => (this._offset = 0));
        nav('›', () => this._offset++);
        box.add_child(header);

        this._grid = new Clutter.GridLayout({column_homogeneous: true});
        this._days = new St.Widget({layout_manager: this._grid});
        box.add_child(this._days);
        item.add_child(box);
        this._menu.addMenuItem(item);

        this._menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._menu.addAction('Date & Time Settings…',
            () => launchCommand('gnome-control-center system datetime'));
    }

    _tick() {
        const now = GLib.DateTime.new_now_local();
        this._time.text = now.format(
            /%-?[HkRT]/.test(this._settings.get_string('clock-format')) ? '%H:%M:%S' : '%l:%M:%S %p').trim();
        this._date.text = now.format('%A, %e %B %Y');
    }

    _drawMonth() {
        this._days.destroy_all_children();
        const today = new Date();
        const first = new Date(today.getFullYear(), today.getMonth() + this._offset, 1);
        const year = first.getFullYear();
        const month = first.getMonth();
        this._month.text = GLib.DateTime.new_local(year, month + 1, 1, 0, 0, 0).format('%B %Y');

        const cell = (text, styleClass, column, row) => {
            this._grid.attach(new St.Label({
                text,
                style_class: styleClass,
                x_align: Clutter.ActorAlign.CENTER,
            }), column, row, 1, 1);
        };
        ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'].forEach(
            (name, i) => cell(name, 'macify-cal-weekday', i, 0));
        // Six fixed weeks, so the panel never changes height.
        for (let i = 0; i < 42; i++) {
            const day = new Date(year, month, 1 - first.getDay() + i);
            let styleClass = 'macify-cal-day';
            if (day.getMonth() !== month)
                styleClass += ' macify-cal-other';
            if (day.toDateString() === today.toDateString())
                styleClass += ' macify-cal-today';
            cell(String(day.getDate()), styleClass, i % 7, 1 + Math.floor(i / 7));
        }
    }

    refresh() {
        if (isDark(this._settings))
            this._menu.actor.remove_style_class_name('macify-glass-menu-light');
        else
            this._menu.actor.add_style_class_name('macify-glass-menu-light');
        if (!this._settings.get_boolean('enable-mac-calendar'))
            this._menu.close();
    }

    _stopTimer() {
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
    }

    destroy() {
        this._stopTimer();
        this._signals.disconnectAll();
        Main.panel.menuManager.removeMenu(this._menu);
        this._menu.destroy();
    }
}
