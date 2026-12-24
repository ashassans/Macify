import Clutter from 'gi://Clutter';
import St from 'gi://St';

import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {getInputSourceManager} from 'resource:///org/gnome/shell/ui/status/keyboard.js';

import {SignalBag, isDark, launchCommand} from './utils.js';

// TopBar keyboard layout button (EN / BN ...), using GNOME's own
// input source manager so it stays in sync with Super+Space etc.
export class MacifyInputSource {
    constructor(settings) {
        this._settings = settings;
        this._signals = new SignalBag();
        this._manager = getInputSourceManager();

        this.button = new PanelMenu.Button(0.0, 'Input Source', false);
        this.button.add_style_class_name('macify-status-button');
        this.button.menu.actor.add_style_class_name('macify-glass-menu');
        this._label = new St.Label({
            style_class: 'macify-input-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.button.add_child(this._label);

        this._signals.connect(this._manager, 'sources-changed', () => this._update());
        this._signals.connect(this._manager, 'current-source-changed', () => this._update());
        this._update();
        this.refresh();
    }

    _update() {
        const current = this._manager.currentSource;
        this._label.text = current ? current.shortName.toUpperCase() : '—';

        const menu = this.button.menu;
        menu.removeAll();
        for (const source of Object.values(this._manager.inputSources)) {
            const item = menu.addAction(source.displayName,
                () => source.activate(true));
            if (source === current)
                item.setOrnament(PopupMenu.Ornament.CHECK);
        }
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addAction('Keyboard Settings…',
            () => launchCommand('gnome-control-center keyboard'));
    }

    refresh() {
        if (isDark(this._settings))
            this.button.menu.actor.remove_style_class_name('macify-glass-menu-light');
        else
            this.button.menu.actor.add_style_class_name('macify-glass-menu-light');
    }

    destroy() {
        this._signals.disconnectAll();
        this.button.destroy();
    }
}
