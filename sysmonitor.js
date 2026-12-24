import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {SignalBag, clamp, isDark, launchCommand} from './utils.js';

const HISTORY_LENGTH = 40;
const CLOCK_TICKS = 100; // USER_HZ on Linux

function readText(path) {
    try {
        const [, contents] = Gio.File.new_for_path(path).load_contents(null);
        return new TextDecoder().decode(contents);
    } catch (_e) {
        return null;
    }
}

function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0)
        return '—';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

function formatRate(bytesPerSecond) {
    return `${formatBytes(bytesPerSecond)}/s`;
}

function formatUptime(seconds) {
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    if (days > 0)
        return `${days}d ${hours}h`;
    if (hours > 0)
        return `${hours}h ${minutes}m`;
    return `${minutes}m`;
}

// Live system monitor: a TopBar button with CPU/RAM at a glance and a
// small popup with CPU graph, memory, disk, network, temperature,
// uptime and the top processes. Everything is read from /proc and
// /sys directly — no helper daemon, nothing leaves the PC.
export class MacifySystemMonitor {
    constructor(settings, icons) {
        this._settings = settings;
        this._icons = icons;
        this._signals = new SignalBag();
        this._destroyed = false;
        this._prevCpu = null;
        this._prevNet = null;
        this._prevProcs = new Map();
        this._prevSampleTime = 0;
        this._cpuHistory = [];
        this._ramHistory = [];
        this._cores = Math.max(1, GLib.get_num_processors());
        this._timerSource = 0;
        this._stats = null;

        this.button = new PanelMenu.Button(0.0, 'System Monitor', false);
        this.button.add_style_class_name('macify-status-button');
        this.button.menu.actor.add_style_class_name('macify-glass-menu');
        this.button.menu.actor.add_style_class_name('macify-sys-menu');
        const box = new St.BoxLayout({
            style_class: 'macify-sys-button-box',
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(this._icons.icon(() => 'monitor'));
        this._buttonLabel = new St.Label({
            text: 'CPU —',
            style_class: 'macify-sys-button-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(this._buttonLabel);
        this.button.add_child(box);

        this._buildMenu();
        this._signals.connect(this.button.menu, 'open-state-changed',
            (_menu, open) => {
                if (open)
                    this._sample(true);
            });
        this._signals.connect(settings, 'changed::system-monitor-label',
            () => this._updateButtonLabel());
        this._signals.connect(settings, 'changed::enable-system-monitor',
            () => this._restartTimer());

        this._sample(false);
        this._restartTimer();
        this.refresh();
    }

    refresh() {
        if (isDark(this._settings))
            this.button.menu.actor.remove_style_class_name('macify-glass-menu-light');
        else
            this.button.menu.actor.add_style_class_name('macify-glass-menu-light');
        this._updateButtonLabel();
        if (this._graph)
            this._graph.queue_repaint();
    }

    _restartTimer() {
        if (this._timerSource) {
            GLib.source_remove(this._timerSource);
            this._timerSource = 0;
        }
        if (!this._settings.get_boolean('enable-system-monitor'))
            return;
        this._timerSource = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, 1, () => {
                if (this._destroyed)
                    return GLib.SOURCE_REMOVE;
                this._sample(this.button.menu.isOpen);
                return GLib.SOURCE_CONTINUE;
            });
    }

    _buildMenu() {
        const item = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'macify-sys-item',
        });
        const container = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'macify-sys',
            width: 330,
        });

        const header = new St.BoxLayout({style_class: 'macify-sys-header'});
        header.add_child(new St.Label({
            text: 'System Monitor',
            style_class: 'macify-sys-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._uptimeLabel = new St.Label({
            text: '',
            style_class: 'macify-sys-meta',
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(this._uptimeLabel);
        container.add_child(header);

        this._cpuCard = this._makeCard(container, 'CPU');
        this._graph = new St.DrawingArea({
            style_class: 'macify-sys-graph',
            width: 306,
            height: 54,
        });
        this._graph.connect('repaint', area => this._drawGraph(area));
        this._cpuCard.box.add_child(this._graph);

        this._ramCard = this._makeCard(container, 'Memory');
        this._diskCard = this._makeCard(container, 'Disk (Home)');
        this._netCard = this._makeCard(container, 'Network');
        this._tempRow = this._makeRow(container, 'Temperature');

        container.add_child(new St.Label({
            text: 'Top Processes',
            style_class: 'macify-sys-section',
        }));
        this._procRows = [];
        for (let i = 0; i < 5; i++) {
            const row = new St.BoxLayout({style_class: 'macify-sys-proc-row'});
            const name = new St.Label({
                text: '—',
                style_class: 'macify-sys-proc-name',
                x_expand: true,
            });
            name.clutter_text.ellipsize = 3; // Pango.EllipsizeMode.END
            const cpu = new St.Label({
                text: '',
                style_class: 'macify-sys-proc-value',
            });
            const mem = new St.Label({
                text: '',
                style_class: 'macify-sys-proc-value',
            });
            row.add_child(name);
            row.add_child(cpu);
            row.add_child(mem);
            container.add_child(row);
            this._procRows.push({row, name, cpu, mem});
        }

        const openButton = new St.Button({
            label: 'Open System Monitor',
            style_class: 'macify-sys-open-button',
            reactive: true,
            track_hover: true,
            x_expand: true,
        });
        openButton.connect('clicked', () => {
            this.button.menu.close();
            const app = Shell.AppSystem.get_default()
                .lookup_app('org.gnome.SystemMonitor.desktop');
            if (app)
                app.activate();
            else
                launchCommand('gnome-system-monitor');
        });
        container.add_child(openButton);

        item.add_child(container);
        this.button.menu.addMenuItem(item);
    }

    _makeCard(container, title) {
        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'macify-sys-card',
        });
        const header = new St.BoxLayout({style_class: 'macify-sys-card-header'});
        header.add_child(new St.Label({
            text: title,
            style_class: 'macify-sys-card-title',
            x_expand: true,
        }));
        const value = new St.Label({
            text: '—',
            style_class: 'macify-sys-card-value',
        });
        header.add_child(value);
        box.add_child(header);
        const track = new St.Widget({style_class: 'macify-sys-bar-track'});
        const fill = new St.Widget({style_class: 'macify-sys-bar-fill'});
        track.add_child(fill);
        box.add_child(track);
        const detail = new St.Label({
            text: '',
            style_class: 'macify-sys-meta',
        });
        box.add_child(detail);
        container.add_child(box);
        return {box, value, fill, detail};
    }

    _makeRow(container, title) {
        const row = new St.BoxLayout({style_class: 'macify-sys-row'});
        row.add_child(new St.Label({
            text: title,
            style_class: 'macify-sys-card-title',
            x_expand: true,
        }));
        const value = new St.Label({
            text: '—',
            style_class: 'macify-sys-card-value',
        });
        row.add_child(value);
        container.add_child(row);
        return {row, value};
    }

    _setBar(card, percent) {
        const width = 306;
        card.fill.set_width(Math.round(width * clamp(percent, 0, 100) / 100));
        if (percent >= 90)
            card.fill.add_style_class_name('macify-sys-bar-hot');
        else
            card.fill.remove_style_class_name('macify-sys-bar-hot');
    }

    _drawGraph(area) {
        const [width, height] = area.get_surface_size();
        const cr = area.get_context();
        const drawLine = (history, r, g, b) => {
            if (history.length < 2)
                return;
            cr.setSourceRGBA(r, g, b, 0.95);
            cr.setLineWidth(2);
            history.forEach((value, i) => {
                const x = width * i / (HISTORY_LENGTH - 1);
                const y = height - 3 - (height - 8) * clamp(value, 0, 100) / 100;
                if (i === 0)
                    cr.moveTo(x, y);
                else
                    cr.lineTo(x, y);
            });
            cr.stroke();
        };
        // Grid lines at 25/50/75%.
        cr.setSourceRGBA(0.55, 0.58, 0.66, 0.25);
        cr.setLineWidth(1);
        for (const fraction of [0.25, 0.5, 0.75]) {
            cr.moveTo(0, height * fraction);
            cr.lineTo(width, height * fraction);
            cr.stroke();
        }
        drawLine(this._ramHistory, 0.72, 0.45, 0.98);
        drawLine(this._cpuHistory, 0.25, 0.62, 1.0);
        cr.$dispose();
    }

    _sample(withProcesses) {
        if (this._destroyed)
            return;
        const now = Date.now();
        const elapsed = this._prevSampleTime
            ? (now - this._prevSampleTime) / 1000
            : 0;
        this._prevSampleTime = now;

        const stats = {
            cpu: this._readCpu(),
            memory: this._readMemory(),
            network: this._readNetwork(elapsed),
            disk: this._readDisk(),
            temperature: this._readTemperature(),
            uptime: this._readUptime(),
            load: this._readLoad(),
        };
        this._stats = stats;

        if (stats.cpu !== null) {
            this._cpuHistory.push(stats.cpu);
            if (this._cpuHistory.length > HISTORY_LENGTH)
                this._cpuHistory.shift();
        }
        if (stats.memory) {
            this._ramHistory.push(stats.memory.percent);
            if (this._ramHistory.length > HISTORY_LENGTH)
                this._ramHistory.shift();
        }
        this._updateButtonLabel();
        if (this.button.menu.isOpen)
            this._updatePopup(stats, withProcesses, elapsed);
    }

    _updateButtonLabel() {
        const mode = this._settings.get_string('system-monitor-label');
        const stats = this._stats;
        if (mode === 'icon' || !stats) {
            this._buttonLabel.text = '';
            this._buttonLabel.visible = false;
            return;
        }
        this._buttonLabel.visible = true;
        const cpu = stats.cpu === null ? '—' : `${Math.round(stats.cpu)}%`;
        if (mode === 'cpu') {
            this._buttonLabel.text = `CPU ${cpu}`;
        } else {
            const ram = stats.memory
                ? `${Math.round(stats.memory.percent)}%`
                : '—';
            this._buttonLabel.text = `CPU ${cpu} · RAM ${ram}`;
        }
    }

    _updatePopup(stats, withProcesses, elapsed) {
        this._uptimeLabel.text = stats.uptime !== null
            ? `Up ${formatUptime(stats.uptime)}`
            : '';

        if (stats.cpu !== null) {
            this._cpuCard.value.text = `${Math.round(stats.cpu)}%`;
            this._setBar(this._cpuCard, stats.cpu);
        }
        this._cpuCard.detail.text =
            `${this._cores} cores · Load ${stats.load} · blue CPU, purple RAM`;
        this._graph.queue_repaint();

        if (stats.memory) {
            const m = stats.memory;
            this._ramCard.value.text = `${Math.round(m.percent)}%`;
            this._setBar(this._ramCard, m.percent);
            this._ramCard.detail.text =
                `${formatBytes(m.used)} of ${formatBytes(m.total)}` +
                (m.swapTotal > 0
                    ? ` · Swap ${formatBytes(m.swapUsed)} of ${formatBytes(m.swapTotal)}`
                    : '');
        }

        if (stats.disk) {
            const d = stats.disk;
            this._diskCard.value.text = `${Math.round(d.percent)}%`;
            this._setBar(this._diskCard, d.percent);
            this._diskCard.detail.text =
                `${formatBytes(d.used)} of ${formatBytes(d.total)} · ${formatBytes(d.free)} free`;
        }

        if (stats.network) {
            this._netCard.value.text =
                `↓ ${formatRate(stats.network.down)}  ↑ ${formatRate(stats.network.up)}`;
            this._setBar(this._netCard,
                clamp(Math.max(stats.network.down, stats.network.up) /
                    (10 * 1024 * 1024) * 100, 0, 100));
            this._netCard.detail.text = 'Download / upload, all interfaces';
        }

        if (stats.temperature !== null) {
            this._tempRow.row.visible = true;
            this._tempRow.value.text = `${Math.round(stats.temperature)}°C`;
        } else {
            this._tempRow.row.visible = false;
        }

        if (withProcesses)
            this._updateProcesses(elapsed);
    }

    _readCpu() {
        const text = readText('/proc/stat');
        if (!text)
            return null;
        const line = text.split('\n').find(l => l.startsWith('cpu '));
        if (!line)
            return null;
        const values = line.trim().split(/\s+/).slice(1).map(Number);
        const idle = (values[3] || 0) + (values[4] || 0);
        const total = values.reduce((sum, v) => sum + v, 0);
        let percent = null;
        if (this._prevCpu) {
            const totalDiff = total - this._prevCpu.total;
            const idleDiff = idle - this._prevCpu.idle;
            if (totalDiff > 0)
                percent = clamp(100 * (1 - idleDiff / totalDiff), 0, 100);
        }
        this._prevCpu = {total, idle};
        return percent;
    }

    _readMemory() {
        const text = readText('/proc/meminfo');
        if (!text)
            return null;
        const get = key => {
            const match = new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(text);
            return match ? Number(match[1]) * 1024 : 0;
        };
        const total = get('MemTotal');
        const available = get('MemAvailable');
        if (!total)
            return null;
        const used = total - available;
        const swapTotal = get('SwapTotal');
        return {
            total,
            used,
            percent: clamp(used / total * 100, 0, 100),
            swapTotal,
            swapUsed: swapTotal - get('SwapFree'),
        };
    }

    _readNetwork(elapsed) {
        const text = readText('/proc/net/dev');
        if (!text)
            return null;
        let rx = 0;
        let tx = 0;
        for (const line of text.split('\n').slice(2)) {
            const [iface, rest] = line.split(':');
            if (!rest || iface.trim() === 'lo')
                continue;
            const fields = rest.trim().split(/\s+/).map(Number);
            rx += fields[0] || 0;
            tx += fields[8] || 0;
        }
        let down = 0;
        let up = 0;
        if (this._prevNet && elapsed > 0) {
            down = Math.max(0, (rx - this._prevNet.rx) / elapsed);
            up = Math.max(0, (tx - this._prevNet.tx) / elapsed);
        }
        this._prevNet = {rx, tx};
        return {down, up};
    }

    _readDisk() {
        try {
            const info = Gio.File.new_for_path(GLib.get_home_dir())
                .query_filesystem_info(
                    'filesystem::size,filesystem::free', null);
            const total = info.get_attribute_uint64('filesystem::size');
            const free = info.get_attribute_uint64('filesystem::free');
            if (!total)
                return null;
            const used = total - free;
            return {
                total,
                free,
                used,
                percent: clamp(used / total * 100, 0, 100),
            };
        } catch (_e) {
            return null;
        }
    }

    _readTemperature() {
        let best = null;
        const consider = milliDegrees => {
            const celsius = milliDegrees / 1000;
            if (celsius >= 10 && celsius <= 120 &&
                (best === null || celsius > best))
                best = celsius;
        };
        try {
            const base = Gio.File.new_for_path('/sys/class/thermal');
            const enumerator = base.enumerate_children(
                'standard::name', Gio.FileQueryInfoFlags.NONE, null);
            let info;
            while ((info = enumerator.next_file(null)) !== null) {
                if (!info.get_name().startsWith('thermal_zone'))
                    continue;
                const text = readText(
                    `/sys/class/thermal/${info.get_name()}/temp`);
                if (text)
                    consider(Number(text.trim()));
            }
        } catch (_e) {
            // No thermal zones (common in VMs): row stays hidden.
        }
        return best;
    }

    _readUptime() {
        const text = readText('/proc/uptime');
        return text ? Number(text.split(/\s+/)[0]) : null;
    }

    _readLoad() {
        const text = readText('/proc/loadavg');
        if (!text)
            return '—';
        return text.trim().split(/\s+/).slice(0, 3).join(' ');
    }

    _updateProcesses(elapsed) {
        const processes = [];
        try {
            const base = Gio.File.new_for_path('/proc');
            const enumerator = base.enumerate_children(
                'standard::name', Gio.FileQueryInfoFlags.NONE, null);
            let info;
            while ((info = enumerator.next_file(null)) !== null) {
                const pid = info.get_name();
                if (!/^\d+$/.test(pid))
                    continue;
                const stat = readText(`/proc/${pid}/stat`);
                if (!stat)
                    continue;
                const open = stat.indexOf('(');
                const close = stat.lastIndexOf(')');
                if (open < 0 || close < 0)
                    continue;
                const name = stat.slice(open + 1, close);
                const fields = stat.slice(close + 2).trim().split(/\s+/);
                const cpuTime = (Number(fields[11]) || 0) +
                    (Number(fields[12]) || 0);
                const rssPages = Number(fields[21]) || 0;
                const prev = this._prevProcs.get(pid);
                let cpuPercent = 0;
                if (prev !== undefined && elapsed > 0) {
                    cpuPercent = clamp(
                        (cpuTime - prev) / CLOCK_TICKS / elapsed /
                            this._cores * 100,
                        0, 100);
                }
                processes.push({
                    pid,
                    name,
                    cpuTime,
                    cpuPercent,
                    memory: rssPages * 4096,
                });
            }
        } catch (_e) {
            // /proc unreadable: keep the previous list.
            return;
        }
        this._prevProcs = new Map(
            processes.map(p => [p.pid, p.cpuTime]));
        processes.sort((a, b) =>
            (b.cpuPercent - a.cpuPercent) || (b.memory - a.memory));
        const top = processes.slice(0, 5);
        this._procRows.forEach((row, i) => {
            const proc = top[i];
            row.row.visible = !!proc;
            if (!proc)
                return;
            row.name.text = proc.name;
            row.cpu.text = `${proc.cpuPercent.toFixed(1)}%`;
            row.mem.text = formatBytes(proc.memory);
        });
    }

    destroy() {
        this._destroyed = true;
        this._signals.disconnectAll();
        if (this._timerSource)
            GLib.source_remove(this._timerSource);
        this.button.destroy();
    }
}
