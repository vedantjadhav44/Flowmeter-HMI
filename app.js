/* FT-100 Industrial Flow Transmitter - Web HMI (Demo) */
(function () {
	'use strict';

	const MODES = ['Continuous Totalizer', 'Batch Dispenser / Dosing', 'Scaled Pulse Output', 'Flow Rate Switch'];
	const FLOW_UNITS = ['M³/HR', 'LPS', 'LPM', 'LPH', 'GPM (US)', 'GPM (UK)'];
	const TOT_UNITS = ['M³', 'Liters', 'Gallons'];
	const FLOW_TO_LPM = [1000 / 60, 60, 1, 1 / 60, 3.785411784, 4.54609];
	const FLOW_TO_TOT_IDX = [0, 1, 1, 1, 2, 2];
	const TOT_TO_L = [1000, 1, 3.785411784];
	let dispUnit = localStorage.getItem('fm_disp_unit') || 'native';

	let ws = null;
	let wsTimer = null;
	let wsPoll = null;
	let wifiTimer = null;
	let pendingSettingsBtn = null;
	let lastTelemetry = null;
	let logRecords = [];
	let loaded = { reports: false, automation: false, settings: false };
	let dirty = { relays: false, meter: false };

	const chart = {
		series: 'both',
		windowSec: 60, // 60, 300, 900, 0(all)
		buf: [],
		maxBuf: 600,
		hoverIdx: -1,
		paused: false
	};
	let ovr = { r1: -1, r2: -1 };

	const $ = (id) => document.getElementById(id);
	const TAB_HASH = { tab_monitor: 'live', tab_reports: 'reports', tab_automation: 'control', tab_settings: 'settings' };
	const HASH_TAB = { live: 'tab_monitor', reports: 'tab_reports', control: 'tab_automation', settings: 'tab_settings' };
	let themeColors = { grid: '#25334d', muted: '#94a3b8', flow: '#38bdf8', tot: '#818cf8' };

	/* ---------- HTTP & UI Helpers ---------- */
	async function api(url, opts = {}) {
		const res = await fetch(url, opts);
		const text = await res.text();
		let data = null;
		try { data = JSON.parse(text); } catch (_) { data = text; }
		return { ok: res.ok, status: res.status, data };
	}

	const getJSON = (url) => api(url).then(r => (r.ok ? r.data : null)).catch(() => null);
	const postJSON = (url, body) => api(url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body)
	});

	function showStatus(id, msg, isErr) {
		const el = $(id);
		if (!el) return;
		el.innerHTML = `<span class="${isErr ? 'err-txt' : 'ok-txt'}">${esc(msg)}</span>`;
		setTimeout(() => { if (el.textContent === msg) el.innerHTML = ''; }, 4000);
	}

	function toast(msg, isErr) {
		const el = $('toast');
		if (!el) return;
		el.textContent = msg;
		el.className = 'toast show' + (isErr ? ' err' : '');
		clearTimeout(el._t);
		el._t = setTimeout(() => el.classList.remove('show'), 3200);
	}

	function esc(s) {
		return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
	}

	function fmtBytes(b) {
		if (!b) return '0 B';
		const u = ['B', 'KB', 'MB', 'GB'];
		const i = Math.floor(Math.log(b) / Math.log(1024));
		return (b / Math.pow(1024, i)).toFixed(1) + ' ' + u[i];
	}

	window.toggleEl = (id, show) => {
		const el = $(id);
		if (el) el.style.display = show ? 'block' : 'none';
	};

	window.markDirty = (key) => { dirty[key] = true; };

	/* ---------- Theme ---------- */
	function applyTheme(t) {
		const theme = t === 'light' ? 'light' : 'dark';
		document.documentElement.setAttribute('data-theme', theme);
		try { localStorage.setItem('fm_theme', theme); } catch (_) {}
		const meta = $('metaThemeColor');
		if (meta) meta.content = theme === 'light' ? '#ffffff' : '#0b1120';
		const ico = $('themeIcon');
		if (ico) ico.setAttribute('href', theme === 'light' ? '#i-moon' : '#i-sun');
		const cs = getComputedStyle(document.documentElement);
		themeColors = {
			grid: cs.getPropertyValue('--border').trim() || '#25334d',
			muted: cs.getPropertyValue('--muted').trim() || '#94a3b8',
			flow: cs.getPropertyValue('--accent').trim() || '#38bdf8',
			tot: cs.getPropertyValue('--accent-2').trim() || '#818cf8'
		};
		drawChart();
	}

	window.toggleTheme = () => {
		const cur = document.documentElement.getAttribute('data-theme');
		applyTheme(cur === 'light' ? 'dark' : 'light');
	};

	/* ---------- Navigation & Lazy Loading ---------- */
	window.jumpTab = (tabId) => {
		const btn = document.querySelector(`.nav-btn[data-tab="${tabId}"]`);
		if (tabId === 'tab_settings') return window.requestSettingsTab(btn);
		window.switchTab(tabId, btn);
	};

	window.copyMeterUrl = () => {
		const ipText = ($('hdr_wifi_sta')?.textContent || '').replace(/^(STA|AP):\s*/i, '').trim();
		const url = ipText ? `http://${ipText}` : location.origin;
		if (navigator.clipboard?.writeText) {
			navigator.clipboard.writeText(url).then(() => toast(`Copied ${url}`)).catch(() => toast(url));
		} else {
			toast(url);
		}
	};

	window.switchTab = (tabId, btn) => {
		document.querySelectorAll('.tab-content').forEach(el => el.classList.remove('active-tab'));
		document.querySelectorAll('.nav-btn').forEach(el => el.classList.remove('active'));
		const target = $(tabId);
		if (target) target.classList.add('active-tab');
		if (btn) btn.classList.add('active');
		if (TAB_HASH[tabId] && location.hash !== '#' + TAB_HASH[tabId]) {
			history.replaceState(null, '', '#' + TAB_HASH[tabId]);
		}

		if (tabId === 'tab_reports') {
			if (!loaded.reports) { loaded.reports = true; fetchReportCSV(); }
			requestAnimationFrame(() => { resizeCanvas(); drawChart(); renderLogs(); });
		} else if (tabId === 'tab_automation') {
			syncRelayForm();
			if (!loaded.automation) {
				loaded.automation = true;
				loadModbusTcp();
				loadBacnet();
				loadMqtt();
				loadShiftReport();
			} else {
				loadShiftReport();
			}
		} else if (tabId === 'tab_settings') {
			syncMeterForm();
			if (!loaded.settings) {
				loaded.settings = true;
				loadModbusRtu();
				loadLogInterval();
				loadApSSID();
				loadWifiInfo();
			}
		}
	};

	window.requestSettingsTab = (btn) => {
		if (sessionStorage.getItem('settings_unlocked') === 'true') {
			switchTab('tab_settings', btn);
		} else {
			pendingSettingsBtn = btn;
			$('settingsAuthModal').style.display = 'flex';
			const p = $('admin_auth_pwd');
			if (p) { p.value = ''; setTimeout(() => p.focus(), 60); }
			$('auth_error_msg').innerHTML = '';
		}
	};

	window.closeSettingsAuthModal = () => {
		$('settingsAuthModal').style.display = 'none';
		pendingSettingsBtn = null;
	};

	window.verifySettingsPassword = async (e) => {
		e.preventDefault();
		const pwd = $('admin_auth_pwd').value;
		const res = await postJSON('/api/auth/verify', { password: pwd });
		if (res.ok && res.data && res.data.authenticated) {
			sessionStorage.setItem('settings_unlocked', 'true');
			const btn = pendingSettingsBtn || $('btn_nav_settings');
			closeSettingsAuthModal();
			switchTab('tab_settings', btn);
		} else {
			showStatus('auth_error_msg', 'Incorrect password.', true);
			$('admin_auth_pwd').value = '';
			$('admin_auth_pwd').focus();
		}
	};

	window.lockSettingsSession = () => {
		sessionStorage.removeItem('settings_unlocked');
		switchTab('tab_monitor', document.querySelector('.nav-btn'));
		toast('Settings locked.');
	};

	/* ---------- Confirm Modal ---------- */
	function openConfirm(title, body, onOk) {
		$('confirmTitle').textContent = title;
		$('confirmBody').textContent = body;
		$('confirmModal').style.display = 'flex';
		$('confirmOkBtn').onclick = () => { closeConfirmModal(); onOk(); };
	}
	window.closeConfirmModal = () => { $('confirmModal').style.display = 'none'; };

	/* ---------- WebSocket & Live Telemetry ---------- */
	function setWsBadge(state) {
		const el = $('ws_badge');
		const fb = $('fault_banner');
		if (!el) return;
		if (state === 'live') {
			el.className = 'pill pill-ok';
			el.innerHTML = '<i class="dot"></i>LIVE';
			if (fb && fb.dataset.ws === '1') { fb.style.display = 'none'; fb.dataset.ws = ''; }
		} else {
			el.className = 'pill pill-err';
			el.innerHTML = '<i class="dot"></i>OFFLINE';
			if (fb) { fb.textContent = 'WebSocket disconnected — attempting to reconnect...'; fb.style.display = 'block'; fb.dataset.ws = '1'; }
		}
	}

	function initWebSocket() {
		if (ws) try { ws.close(); } catch (_) {}
		clearInterval(wsPoll);
		ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
		ws.onopen = () => {
			setWsBadge('live');
			clearTimeout(wsTimer);
			ws.send('get_flowmeter');
			wsPoll = setInterval(() => { if (ws && ws.readyState === 1) ws.send('get_flowmeter'); }, 1000);
		};
		ws.onclose = () => {
			clearInterval(wsPoll);
			setWsBadge('off');
			wsTimer = setTimeout(initWebSocket, 2000);
		};
		ws.onmessage = (ev) => {
			try {
				const d = JSON.parse(ev.data);
				if (d.type === 'flowmeter') onTelemetry(d);
			} catch (_) {}
		};
	}

	window.setDisplayUnit = (val) => {
		dispUnit = val;
		localStorage.setItem('fm_disp_unit', val);
		if (lastTelemetry) onTelemetry(lastTelemetry);
	};

	function onTelemetry(d) {
		lastTelemetry = d;
		const srcFlowIdx = d.flow_unit_idx ?? 2;
		const srcTotIdx = d.total_unit_idx ?? 1;
		let flow = parseFloat(d.flow_rate || 0);
		let tot = parseFloat(d.total_flow || 0);
		let fUnit = d.flow_unit || FLOW_UNITS[srcFlowIdx] || 'LPM';
		let tUnit = d.total_unit || TOT_UNITS[srcTotIdx] || 'Liters';
		let totFactor = 1;

		if (dispUnit !== 'native') {
			const dstF = parseInt(dispUnit, 10);
			if (dstF >= 0 && dstF < FLOW_UNITS.length) {
				const dstT = FLOW_TO_TOT_IDX[dstF];
				const srcLPerTot = (srcFlowIdx === 5) ? 4.54609 : (TOT_TO_L[srcTotIdx] || 1);
				const dstLPerTot = (dstF === 5) ? 4.54609 : (TOT_TO_L[dstT] || 1);
				flow = flow * ((FLOW_TO_LPM[srcFlowIdx] || 1) / FLOW_TO_LPM[dstF]);
				totFactor = srcLPerTot / dstLPerTot;
				tot = tot * totFactor;
				fUnit = FLOW_UNITS[dstF];
				tUnit = (dstF === 5) ? 'Gallons (UK)' : TOT_UNITS[dstT];
			}
		}

		$('val_flow_rate').textContent = flow.toFixed(3);
		$('flow_unit_badge').textContent = fUnit;
		$('flow_unit_label').textContent = fUnit;

		const spanMax = (d.relay1_sp > 0) ? Math.max(100, d.relay1_sp * 1.25) : 100;
		const pct = Math.min(100, Math.max(0, (flow / spanMax) * 100));
		$('flow_span_max').textContent = spanMax.toFixed(1);
		$('flow_span_pct').textContent = pct.toFixed(1) + '%';
		$('flow_span_bar').style.width = pct.toFixed(1) + '%';

		const [iPart, dPart] = tot.toFixed(3).split('.');
		$('val_total_flow').textContent = iPart.padStart(6, '0') + '.' + dPart;
		$('total_unit_badge').textContent = tUnit;
		$('total_unit_label').textContent = tUnit;

		const modeIdx = d.op_mode_idx ?? 0;
		$('hdr_mode').textContent = d.op_mode || MODES[modeIdx] || MODES[0];

		const sel = $('disp_unit_select');
		if (sel && sel.value !== dispUnit) sel.value = dispUnit;
		const batchBox = $('batch_progress_box');
		const modeBox = $('mode_status_box');
		const modeTxt = $('mode_status_text');
		const pulseBtn = $('btn_reset_pulse');
		if (modeIdx === 1) {
			batchBox.style.display = 'block';
			if (modeBox) modeBox.style.display = 'none';
			const bv = parseFloat(d.batch_value || 0);
			const target = parseFloat(d.relay1_sp || 100);
			$('val_batch').textContent = bv.toFixed(3);
			$('batch_span_bar').style.width = (target > 0 ? Math.min(100, (bv / target) * 100) : 0).toFixed(1) + '%';
		} else if (modeIdx === 2 || modeIdx === 3) {
			batchBox.style.display = 'none';
			if (modeBox) {
				modeBox.style.display = 'block';
				modeTxt.textContent = modeIdx === 2 ? 'Scaled Pulse Output Active' : `Rate Switch: DO1=${parseFloat(d.relay1_sp || 0).toFixed(1)}, DO2=${parseFloat(d.relay2_sp || 0).toFixed(1)}`;
				pulseBtn.style.display = modeIdx === 2 ? 'inline-flex' : 'none';
			}
		} else {
			batchBox.style.display = 'none';
			if (modeBox) modeBox.style.display = 'none';
		}

		const r1 = !!d.relay1_status, r2 = !!d.relay2_status;
		const r1sp = parseFloat(d.relay1_sp || 0), r2sp = parseFloat(d.relay2_sp || 0);
		$('hdr_r1').className = 'relay-pill ' + (r1 ? 'on' : 'off');
		$('hdr_r1').innerHTML = `DO1: ${r1 ? 'ON' : 'OFF'} <small>(${r1sp.toFixed(1)})</small>`;
		$('hdr_r2').className = 'relay-pill ' + (r2 ? 'on' : 'off');
		$('hdr_r2').innerHTML = `DO2: ${r2 ? 'ON' : 'OFF'} <small>(${r2sp.toFixed(1)})</small>`;

		if ($('auto_r1_pill')) {
			$('auto_r1_pill').className = 'relay-pill ' + (r1 ? 'on' : 'off');
			$('auto_r1_pill').textContent = r1 ? 'ON' : 'OFF';
			$('auto_r2_pill').className = 'relay-pill ' + (r2 ? 'on' : 'off');
			$('auto_r2_pill').textContent = r2 ? 'ON' : 'OFF';
		}

		$('badge_rtu').className = 'pill ' + (d.healthy ? 'pill-ok' : 'pill-err') + ' hide-sm clickable';
		$('badge_rtu').textContent = d.healthy ? 'RTU: OK' : 'RTU: ERR';
		if ($('hud_rtu_sm')) {
			$('hud_rtu_sm').className = 'pill ' + (d.healthy ? 'pill-ok' : 'pill-err');
			$('hud_rtu_sm').textContent = d.healthy ? 'RTU: OK' : 'RTU: ERR';
		}
		const fb = $('fault_banner');
		if (fb && !fb.dataset.ws) {
			if (!d.healthy) {
				fb.textContent = 'Modbus RTU Sensor Link Error — check RS485 wiring or slave ID.';
				fb.style.display = 'block';
			} else {
				fb.style.display = 'none';
			}
		}
		if (d.relay1_override !== undefined) ovr.r1 = d.relay1_override;
		if (d.relay2_override !== undefined) ovr.r2 = d.relay2_override;
		syncOverrideUI();
		$('badge_mbtcp').className = 'pill ' + (d.mbtcp_active ? 'pill-ok' : 'pill-off') + ' hide-sm clickable';
		$('badge_mbtcp').textContent = d.mbtcp_active ? 'TCP: ' + (d.mbtcp_port || 502) : 'TCP: OFF';
		if ($('badge_bacnet')) {
			$('badge_bacnet').className = 'pill ' + (d.bacnet_active ? 'pill-ok' : 'pill-off') + ' hide-sm clickable';
			$('badge_bacnet').textContent = d.bacnet_active ? 'BACnet: ON' : 'BACnet: OFF';
		}

		$('val_scale_factor').textContent = parseFloat(d.scale_factor || 1).toFixed(3);
		$('val_relay1_sp').textContent = r1sp.toFixed(3);
		$('val_relay2_sp').textContent = r2sp.toFixed(3);
		if (d.uptime) $('val_uptime').textContent = d.uptime;
		if (d.time) {
			const te = $('hdr_sys_time');
			if (te) {
				te.title = 'System / RTC Time: ' + d.time;
				te.textContent = (window.innerWidth <= 520 && d.time.length >= 19) ? d.time.slice(11, 19) : d.time;
			}
		}
		$('kpi_flow_unit').textContent = fUnit;
		$('kpi_tot_unit').textContent = tUnit;

		if (!chart.paused) {
			chart.buf.push({ t: Date.now(), flow, total: tot });
			if (chart.buf.length > chart.maxBuf) chart.buf.shift();
			updateSparkline();
			if ($('tab_reports').classList.contains('active-tab')) drawChart();
		}
	}

	function updateSparkline() {
		const poly = $('flow_spark');
		if (!poly || chart.buf.length < 2) return;
		const slice = chart.buf.slice(-60);
		let min = Infinity, max = -Infinity;
		for (const p of slice) { if (p.flow < min) min = p.flow; if (p.flow > max) max = p.flow; }
		const span = max - min || 1;
		const pts = slice.map((p, i) => {
			const x = ((i / (slice.length - 1)) * 120).toFixed(1);
			const y = (33 - ((p.flow - min) / span) * 30).toFixed(1);
			return `${x},${y}`;
		}).join(' ');
		poly.setAttribute('points', pts);
	}

	function syncRelayForm() {
		if (!lastTelemetry || dirty.relays) return;
		if (lastTelemetry.relay1_mode !== undefined) $('cfg_r1_mode').value = lastTelemetry.relay1_mode;
		if (lastTelemetry.relay1_sp !== undefined) $('cfg_r1_sp').value = Number(lastTelemetry.relay1_sp).toFixed(3);
		if (lastTelemetry.relay2_mode !== undefined) $('cfg_r2_mode').value = lastTelemetry.relay2_mode;
		if (lastTelemetry.relay2_sp !== undefined) $('cfg_r2_sp').value = Number(lastTelemetry.relay2_sp).toFixed(3);
	}

	function syncMeterForm() {
		if (!lastTelemetry || dirty.meter) return;
		if (lastTelemetry.flow_unit_idx !== undefined) $('cfg_flow_unit').value = lastTelemetry.flow_unit_idx;
		if (lastTelemetry.total_unit_idx !== undefined) $('cfg_total_unit').value = lastTelemetry.total_unit_idx;
		if (lastTelemetry.op_mode_idx !== undefined) $('cfg_op_mode').value = lastTelemetry.op_mode_idx;
		if (lastTelemetry.scale_factor !== undefined) $('cfg_scale_factor').value = Number(lastTelemetry.scale_factor).toFixed(3);
	}

	/* ---------- Dual-Axis Canvas Chart ---------- */
	function getChartSlice() {
		if (!chart.windowSec || chart.buf.length === 0) return chart.buf;
		const cutoff = Date.now() - chart.windowSec * 1000;
		const sliced = chart.buf.filter(p => p.t >= cutoff);
		return sliced.length >= 2 ? sliced : chart.buf.slice(-Math.min(chart.buf.length, 30));
	}

	function resizeCanvas() {
		const c = $('dualTrendCanvas');
		if (!c || !c.parentElement) return;
		const dpr = Math.min(window.devicePixelRatio || 1, 2);
		const w = c.parentElement.clientWidth;
		const h = c.parentElement.clientHeight;
		if (w > 0 && h > 0) {
			c.width = w * dpr;
			c.height = h * dpr;
			c.getContext('2d').setTransform(dpr, 0, 0, dpr, 0, 0);
		}
	}

	function drawChart() {
		const c = $('dualTrendCanvas');
		if (!c || !c.parentElement) return;
		const ctx = c.getContext('2d');
		const W = c.parentElement.clientWidth;
		const H = c.parentElement.clientHeight;
		if (!W || !H) return;

		ctx.clearRect(0, 0, W, H);
		const { grid: cGrid, muted: cMuted, flow: cFlow, tot: cTot } = themeColors;

		const pad = { t: 18, r: 48, b: 24, l: 48 };
		const pW = W - pad.l - pad.r;
		const pH = H - pad.t - pad.b;

		// Grid
		ctx.strokeStyle = cGrid;
		ctx.lineWidth = 1;
		ctx.font = '11px ui-monospace, monospace';
		for (let i = 0; i <= 4; i++) {
			const y = pad.t + (pH * i) / 4;
			ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(W - pad.r, y); ctx.stroke();
		}

		const data = getChartSlice();
		if (data.length < 2) {
			ctx.fillStyle = cMuted;
			ctx.textAlign = 'center';
			ctx.fillText('Collecting live samples...', W / 2, H / 2);
			return;
		}

		let fMin = Infinity, fMax = -Infinity, tMin = Infinity, tMax = -Infinity, fSum = 0;
		for (const p of data) {
			if (p.flow < fMin) fMin = p.flow;
			if (p.flow > fMax) fMax = p.flow;
			if (p.total < tMin) tMin = p.total;
			if (p.total > tMax) tMax = p.total;
			fSum += p.flow;
		}
		$('kpi_peak_flow').textContent = fMax.toFixed(3);
		$('kpi_avg_flow').textContent = (fSum / data.length).toFixed(3);
		$('kpi_min_flow').textContent = fMin.toFixed(3);
		$('kpi_volume_delta').textContent = (tMax - tMin).toFixed(3);

		const fPad = Math.max(1, (fMax - fMin) * 0.15);
		const yFMin = Math.max(0, fMin - fPad), yFMax = fMax + fPad;
		const tPad = Math.max(0.1, (tMax - tMin) * 0.15);
		const yTMin = tMin - tPad, yTMax = tMax + tPad;

		const gx = (i) => pad.l + (i / (data.length - 1)) * pW;
		const gyF = (v) => pad.t + pH - ((v - yFMin) / (yFMax - yFMin || 1)) * pH;
		const gyT = (v) => pad.t + pH - ((v - yTMin) / (yTMax - yTMin || 1)) * pH;

		// Left axis labels (Flow)
		if (chart.series !== 'total') {
			ctx.fillStyle = cFlow;
			ctx.textAlign = 'right';
			for (let i = 0; i <= 4; i++) {
				const val = yFMax - ((yFMax - yFMin) * i) / 4;
				ctx.fillText(val.toFixed(1), pad.l - 6, pad.t + (pH * i) / 4 + 4);
			}
		}
		// Right axis labels (Total)
		if (chart.series !== 'flow') {
			ctx.fillStyle = cTot;
			ctx.textAlign = 'left';
			for (let i = 0; i <= 4; i++) {
				const val = yTMax - ((yTMax - yTMin) * i) / 4;
				ctx.fillText(val.toFixed(1), W - pad.r + 6, pad.t + (pH * i) / 4 + 4);
			}
		}

		// Totalizer line
		if (chart.series !== 'flow') {
			ctx.strokeStyle = cTot;
			ctx.lineWidth = 2;
			ctx.beginPath();
			data.forEach((p, i) => { i ? ctx.lineTo(gx(i), gyT(p.total)) : ctx.moveTo(gx(i), gyT(p.total)); });
			ctx.stroke();
		}

		// Flow line + subtle fill
		if (chart.series !== 'total') {
			ctx.strokeStyle = cFlow;
			ctx.lineWidth = 2;
			ctx.beginPath();
			data.forEach((p, i) => { i ? ctx.lineTo(gx(i), gyF(p.flow)) : ctx.moveTo(gx(i), gyF(p.flow)); });
			ctx.stroke();
		}

		// Hover crosshair
		if (chart.hoverIdx >= 0 && chart.hoverIdx < data.length) {
			const i = chart.hoverIdx;
			const x = gx(i);
			ctx.strokeStyle = cMuted;
			ctx.setLineDash([3, 3]);
			ctx.beginPath(); ctx.moveTo(x, pad.t); ctx.lineTo(x, pad.t + pH); ctx.stroke();
			ctx.setLineDash([]);
		}
	}

	function initChartEvents() {
		const c = $('dualTrendCanvas');
		const tip = $('chartTooltip');
		if (!c || !tip) return;
		const onMove = (clientX) => {
			const data = getChartSlice();
			if (data.length < 2) return;
			const rect = c.getBoundingClientRect();
			const relX = Math.max(0, Math.min(1, (clientX - 48 - rect.left) / Math.max(1, rect.width - 96)));
			const idx = Math.round(relX * (data.length - 1));
			chart.hoverIdx = idx;
			const pt = data[idx];
			const tm = new Date(pt.t).toLocaleTimeString();
			tip.innerHTML = `<strong>${tm}</strong><br>Flow: ${pt.flow.toFixed(3)}<br>Total: ${pt.total.toFixed(3)}`;
			tip.style.display = 'block';
			tip.style.left = Math.min(rect.width - 130, Math.max(8, clientX - rect.left + 10)) + 'px';
			tip.style.top = '8px';
			drawChart();
		};
		c.addEventListener('mousemove', e => onMove(e.clientX));
		c.addEventListener('touchmove', e => { if (e.touches[0]) onMove(e.touches[0].clientX); }, { passive: true });
		c.addEventListener('mouseleave', () => { chart.hoverIdx = -1; tip.style.display = 'none'; drawChart(); });
	}

	window.setChartSeries = (s) => {
		chart.series = s;
		document.querySelectorAll('#chartSeriesToggle .seg-btn').forEach(b => b.classList.toggle('active', b.dataset.series === s));
		drawChart();
	};

	window.setChartWindow = (w, btn) => {
		const map = { '1m': 60, '5m': 300, '15m': 900, 'all': 0 };
		chart.windowSec = map[w] ?? 60;
		document.querySelectorAll('#chartTimeDiv .seg-btn').forEach(b => b.classList.remove('active'));
		if (btn) btn.classList.add('active');
		drawChart();
	};

	window.toggleChartPause = () => {
		chart.paused = !chart.paused;
		const b = $('chartPauseBtn');
		if (b) b.textContent = chart.paused ? 'Resume' : 'Pause';
		toast(chart.paused ? 'Chart paused.' : 'Chart resumed.');
	};

	/* ---------- Historical Logs & Reports ---------- */
	window.fetchReportCSV = async (notify) => {
		const r = await api('/report.csv');
		if (!r.ok || !r.data) {
			$('logsTableBody').innerHTML = '<tr><td colspan="7" class="muted center">No records stored in flash yet.</td></tr>';
			return;
		}
		logRecords = [];
		const lines = String(r.data).split('\n');
		for (let i = 1; i < lines.length; i++) {
			const c = lines[i].trim().split(',');
			if (c.length >= 3) {
				logRecords.push({
					ts: c[0]?.trim() || '',
					flow: c[1]?.trim() || '0.000',
					total: c[2]?.trim() || '0.000',
					flowUnit: c[3]?.trim() || 'LPM',
					totalUnit: c[4]?.trim() || 'Liters',
					event: c[5]?.trim() || 'Routine Log',
					mode: c[6]?.trim() || 'Totalizer',
					r1: c[7]?.trim() || 'OFF',
					r2: c[8]?.trim() || 'OFF'
				});
			}
		}
		renderLogs();
		if (notify) toast(`Loaded ${logRecords.length} records.`);
	};

	function getFilteredLogs() {
		const f = $('filter_from').value, t = $('filter_to').value;
		const fMs = f ? new Date(f).getTime() : 0;
		const tMs = t ? new Date(t).getTime() : Infinity;
		return logRecords.filter(r => {
			if (!r.ts) return true;
			const ms = new Date(r.ts.replace(' ', 'T')).getTime();
			return isNaN(ms) || (ms >= fMs && ms <= tMs);
		});
	}

	function renderLogs() {
		const tbody = $('logsTableBody');
		if (!tbody) return;
		const list = getFilteredLogs();
		if (!list.length) {
			tbody.innerHTML = '<tr><td colspan="7" class="muted center">No records match the selected range.</td></tr>';
			return;
		}
		tbody.innerHTML = list.slice(-100).reverse().map(r => {
			const ev = r.event && r.event !== 'Routine Log';
			return `<tr class="${ev ? 'event-row' : ''}">
				<td>${esc(r.ts)}</td>
				<td><strong>${esc(r.flow)}</strong> <small>${esc(r.flowUnit)}</small></td>
				<td>${esc(r.total)} <small>${esc(r.totalUnit)}</small></td>
				<td>${esc(r.mode)}</td>
				<td><span class="relay-pill ${r.r1 === 'ON' ? 'on' : 'off'}">${esc(r.r1)}</span></td>
				<td><span class="relay-pill ${r.r2 === 'ON' ? 'on' : 'off'}">${esc(r.r2)}</span></td>
				<td>${esc(r.event)}</td>
			</tr>`;
		}).join('');
	}

	window.applyTimePreset = (preset, btn) => {
		document.querySelectorAll('.preset-row .chip').forEach(c => c.classList.remove('active'));
		if (btn) btn.classList.add('active');
		const now = new Date(), from = new Date();
		const pad = (n) => (n < 10 ? '0' : '') + n;
		const fmt = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;

		if (preset === 'all') {
			$('filter_from').value = '';
			$('filter_to').value = '';
		} else {
			if (preset === '15m') from.setMinutes(now.getMinutes() - 15);
			else if (preset === '1h') from.setHours(now.getHours() - 1);
			else if (preset === 'today') from.setHours(0, 0, 0, 0);
			else if (preset === '24h') from.setHours(now.getHours() - 24);
			$('filter_from').value = fmt(from);
			$('filter_to').value = fmt(now);
		}
		renderLogs();
	};

	window.downloadFilteredCSV = () => {
		const rows = getFilteredLogs();
		if (!rows.length) return toast('No records to export.', true);
		const cols = [
			['col_ts', 'Timestamp', r => r.ts],
			['col_flow', 'Flow Rate', r => `${r.flow} ${r.flowUnit}`],
			['col_tot', 'Totalizer', r => `${r.total} ${r.totalUnit}`],
			['col_mode', 'Mode', r => r.mode],
			['col_relays', 'DO1,DO2', r => `${r.r1},${r.r2}`],
			['col_event', 'Event', r => r.event]
		].filter(c => $(c[0])?.checked);

		if (!cols.length) return toast('Select at least one column.', true);
		const csv = [cols.map(c => c[1]).join(','), ...rows.map(r => cols.map(c => c[2](r)).join(','))].join('\n');
		const a = document.createElement('a');
		a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
		a.download = `Flowmeter_Report_${new Date().toISOString().slice(0, 10)}.csv`;
		a.click();
	};

	window.printOfficialReport = () => {
		const rows = getFilteredLogs();
		if (!rows.length) return toast('No records to print.', true);
		let maxF = 0, minF = Infinity, sumF = 0;
		rows.forEach(r => {
			const f = parseFloat(r.flow) || 0;
			if (f > maxF) maxF = f;
			if (f < minF) minF = f;
			sumF += f;
		});
		const netV = (parseFloat(rows[rows.length - 1].total) || 0) - (parseFloat(rows[0].total) || 0);
		const trs = rows.slice(-250).map(r =>
			`<tr><td>${esc(r.ts)}</td><td>${esc(r.flow)} ${esc(r.flowUnit)}</td><td>${esc(r.total)} ${esc(r.totalUnit)}</td><td>${esc(r.mode)}</td><td>${esc(r.r1)}</td><td>${esc(r.r2)}</td><td>${esc(r.event)}</td></tr>`
		).join('');
		$('printableReportSheet').innerHTML = `
			<div class="sheet-header"><svg class="print-logo" width="32" height="32" viewBox="0 0 32 32" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect width="32" height="32" rx="8" fill="#0ea5e9" fill-opacity="0.15" stroke="#38bdf8" stroke-width="1.5"/><path d="M5 17h4l3-7 4 12 3-7 3 2h5" stroke="#38bdf8" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg><div><h1>FLOWLINK HMI &bull; OFFICIAL FLOW REPORT</h1><p>Digital Flow Transmitter Model FT-100</p></div></div>
			<div class="sheet-meta"><div><strong>Tag:</strong> ${esc($('hdr_tag').textContent)}</div><div><strong>Generated:</strong> ${esc(new Date().toLocaleString())}</div><div><strong>Period:</strong> ${esc(($('filter_from').value || 'Start') + ' to ' + ($('filter_to').value || 'Now'))}</div><div><strong>Mode:</strong> ${esc($('hdr_mode').textContent)}</div></div>
			<div class="sheet-kpis"><div><span>Max Flow:</span> <strong>${maxF.toFixed(3)}</strong></div><div><span>Avg Flow:</span> <strong>${(sumF / rows.length).toFixed(3)}</strong></div><div><span>Min Flow:</span> <strong>${(minF === Infinity ? 0 : minF).toFixed(3)}</strong></div><div><span>Net Volume:</span> <strong>${netV.toFixed(3)}</strong></div></div>
			<table class="print-table"><thead><tr><th>Timestamp</th><th>Flow Rate</th><th>Totalizer</th><th>Mode</th><th>DO1</th><th>DO2</th><th>Event</th></tr></thead><tbody>${trs}</tbody></table>
			<div class="sheet-sigs"><div>Prepared By: _____________________</div><div>Verified By (QC): _____________________</div></div>`;
		window.print();
	};

	window.promptClearLogs = () => openConfirm('Clear Flash Logs', 'Permanently delete all stored log records?', async () => {
		await api('/report.json', { method: 'DELETE' });
		logRecords = [];
		renderLogs();
		toast('Flash log buffer cleared.');
	});

	window.promptResetTotalizer = () => openConfirm('Reset Totalizer', 'Reset cumulative totalizer volume to 0.000? This action is logged.', async () => {
		const r = await postJSON('/api/totalizer/reset', {});
		toast(r.ok ? 'Totalizer reset sent to FT-100.' : 'Reset failed. Check RTU link.', !r.ok);
	});

	/* ---------- Automation & SCADA ---------- */
	function syncOverrideUI() {
		[['ovr_r1_seg', ovr.r1], ['ovr_r2_seg', ovr.r2]].forEach(([id, val]) => {
			const el = $(id);
			if (el) el.querySelectorAll('.seg-btn').forEach(b => b.classList.toggle('active', +b.dataset.val === val));
		});
	}

	window.setRelayOverride = async (ch, val) => {
		if (ch === 1) ovr.r1 = val; else ovr.r2 = val;
		syncOverrideUI();
		const r = await postJSON('/api/automation/relays/override', { r1_override: ovr.r1, r2_override: ovr.r2 });
		toast(r.ok ? `DO${ch} ${val === -1 ? 'Auto' : val === 1 ? 'Forced ON' : 'Forced OFF'}` : 'Override failed.', !r.ok);
	};

	window.saveRelayAutomation = async (e) => {
		e.preventDefault();
		const r = await postJSON('/api/automation/relays', {
			r1_mode: +$('cfg_r1_mode').value,
			r1_sp: parseFloat($('cfg_r1_sp').value),
			r2_mode: +$('cfg_r2_mode').value,
			r2_sp: parseFloat($('cfg_r2_sp').value)
		});
		dirty.relays = false;
		showStatus('relay_save_status', r.ok ? 'Relay limits saved.' : 'Save failed.', !r.ok);
	};

	async function loadModbusTcp() {
		const d = await getJSON('/api/automation/modbus_tcp');
		if (!d) return;
		$('cfg_mbtcp_en').checked = !!d.enabled;
		if (d.port) $('cfg_mbtcp_port').value = d.port;
		if (d.unit_id) $('cfg_mbtcp_uid').value = d.unit_id;
	}

	window.saveModbusTcpConfig = async (e) => {
		e.preventDefault();
		const r = await postJSON('/api/automation/modbus_tcp', {
			enabled: $('cfg_mbtcp_en').checked,
			port: +$('cfg_mbtcp_port').value || 502,
			unit_id: +$('cfg_mbtcp_uid').value || 1
		});
		showStatus('mbtcp_save_status', r.ok ? 'Modbus TCP saved.' : 'Save failed.', !r.ok);
	};

	async function loadBacnet() {
		const d = await getJSON('/api/automation/bacnet');
		if (!d) return;
		$('cfg_bac_en').checked = !!d.enabled;
		if (d.port) $('cfg_bac_port').value = d.port;
		if (d.device_id) $('cfg_bac_dev').value = d.device_id;
	}

	window.saveBacnetConfig = async (e) => {
		e.preventDefault();
		const r = await postJSON('/api/automation/bacnet', {
			enabled: $('cfg_bac_en').checked,
			port: +$('cfg_bac_port').value || 47808,
			device_id: +$('cfg_bac_dev').value || 38301
		});
		showStatus('bac_save_status', r.ok ? 'BACnet/IP saved.' : 'Save failed.', !r.ok);
	};

	async function loadMqtt() {
		const d = await getJSON('/mqttConfig.json');
		if (!d) return;
		$('mqtt_enabled').checked = !!d.enabled;
		toggleEl('mqtt_fields', !!d.enabled);
		if (d.broker) $('mqtt_broker').value = d.broker;
		if (d.port) $('mqtt_port').value = d.port;
		if (d.user) $('mqtt_user').value = d.user;
		if (d.pass) $('mqtt_pass').value = d.pass;
		if (d.topic) $('mqtt_topic').value = d.topic;
		if ($('sp_enabled')) {
			$('sp_enabled').checked = !!d.sparkplug_en;
			toggleEl('sp_fields', !!d.sparkplug_en);
			if (d.sp_group) $('sp_group').value = d.sp_group;
			if (d.sp_node) $('sp_node').value = d.sp_node;
		}
		$('badge_mqtt').className = 'pill ' + (d.enabled ? 'pill-ok' : 'pill-off') + ' hide-sm';
		$('badge_mqtt').textContent = d.enabled ? (d.sparkplug_en ? 'SP-B: ON' : 'MQTT: ON') : 'MQTT: OFF';
	}

	window.sendModeCmd = async (cmd) => {
		const r = await postJSON('/api/mode/command', { cmd });
		if (r.ok) toast(cmd === 2 ? 'Batch counter reset sent.' : 'Pulse counter reset sent.');
		else toast('Mode command failed', 'err');
	};

	async function pollFleet() {
		const tbody = $('fleet_tbody');
		if (!tbody) return;
		const d = await getJSON('/api/fleet.json');
		if (!d || !Array.isArray(d.peers)) return;
		if ($('fleet_count')) $('fleet_count').textContent = d.peers.length;
		if (d.peers.length === 0) {
			tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;opacity:.6">No meters discovered on Wi-Fi yet</td></tr>';
			return;
		}
		tbody.innerHTML = d.peers.map(p => `<tr>
			<td><strong>${p.id}</strong><br><small>${p.mode || ''}</small></td>
			<td><a class="btn btn-sm btn-primary" href="?ip=${p.ip}">Open ${p.ip} &#8599;</a></td>
			<td>${(+p.flow).toFixed(3)} ${p.fu || ''}</td>
			<td>${(+p.tot).toFixed(3)} ${p.tu || ''}</td>
			<td>DO1:${p.r1 ? 'ON' : 'OFF'} / DO2:${p.r2 ? 'ON' : 'OFF'}</td>
			<td><span class="pill ${p.ok ? 'pill-ok' : 'pill-err'}">${p.ok ? 'OK' : 'ERR'}</span></td>
		</tr>`).join('');
	}
	// Fleet polling is started in DOMContentLoaded to avoid socket burst on load

	window.saveMqttConfig = async (e) => {
		e.preventDefault();
		const r = await postJSON('/mqttConfig', {
			enabled: $('mqtt_enabled').checked,
			broker: $('mqtt_broker').value.trim(),
			port: +$('mqtt_port').value || 1883,
			user: $('mqtt_user').value.trim(),
			pass: $('mqtt_pass').value.trim(),
			topic: $('mqtt_topic').value.trim(),
			sparkplug_en: $('sp_enabled').checked,
			sp_group: $('sp_group').value.trim() || 'Plant-A',
			sp_node: $('sp_node').value.trim() || 'FT-100-FM01'
		});
		if (r.ok) {
			showStatus('mqtt_status', 'Saved! Rebooting to connect...', false);
			setTimeout(() => location.reload(), 3000);
		} else {
			showStatus('mqtt_status', 'Failed to save MQTT.', true);
		}
	};

	async function loadShiftReport() {
		const d = await getJSON('/api/automation/shift_report');
		if (!d) return;
		$('shift_en').checked = !!d.enabled;
		toggleEl('shift_fields', !!d.enabled);
		if (d.shift_mode !== undefined) $('shift_mode').value = d.shift_mode;
		if (d.webhook_url) $('shift_webhook_url').value = d.webhook_url;
		if (d.current_shift) $('shift_badge_name').textContent = d.current_shift;
		if (d.current_volume !== undefined) $('shift_val_vol').textContent = d.current_volume.toFixed(3);
		if (d.avg_flow !== undefined) $('shift_val_avg').textContent = d.avg_flow.toFixed(3);
		if (d.peak_flow !== undefined) $('shift_val_peak').textContent = d.peak_flow.toFixed(3);
		$('shift_val_trips').textContent = `R1: ${d.relay1_trips ?? 0} | R2: ${d.relay2_trips ?? 0}`;
	}

	window.saveShiftReportConfig = async (e) => {
		e.preventDefault();
		const r = await postJSON('/api/automation/shift_report', {
			enabled: $('shift_en').checked,
			shift_mode: +$('shift_mode').value || 0,
			webhook_url: $('shift_webhook_url').value.trim()
		});
		showStatus('shift_save_status', r.ok ? 'Shift config saved.' : 'Save failed.', !r.ok);
	};

	window.sendTestShiftReport = async () => {
		showStatus('shift_save_status', 'Sending test webhook...', false);
		const r = await postJSON('/api/automation/shift_report/test', {});
		const ok = r.ok && r.data && r.data.status === 'success';
		showStatus('shift_save_status', ok ? (r.data.message || 'Test delivered!') : (r.data?.message || 'Delivery failed.'), !ok);
	};

	/* ---------- Settings, Wi-Fi & OTA ---------- */
	window.saveMeterSettings = async (e) => {
		e.preventDefault();
		const r = await postJSON('/api/settings/meter', {
			flow_unit: +$('cfg_flow_unit').value,
			total_unit: +$('cfg_total_unit').value,
			op_mode: +$('cfg_op_mode').value,
			scale_factor: parseFloat($('cfg_scale_factor').value)
		});
		dirty.meter = false;
		showStatus('meter_save_status', r.ok ? 'Applied to FT-100 & saved.' : 'Write failed.', !r.ok);
	};

	async function loadModbusRtu() {
		const d = await getJSON('/modbusConfig.json');
		if (!d) return;
		if (d.baud_rate) $('cfg_mb_baud').value = d.baud_rate;
		if (d.slave_id) $('cfg_mb_slave').value = d.slave_id;
	}

	async function loadLogInterval() {
		const d = await getJSON('/logInterval.json');
		if (d && d.interval) $('cfg_log_interval').value = d.interval;
	}

	window.saveModbusRtu = async (e) => {
		e.preventDefault();
		const r1 = await postJSON('/modbusConfig', { baud_rate: +$('cfg_mb_baud').value, slave_id: +$('cfg_mb_slave').value });
		if (r1.ok) {
			await postJSON('/setLogInterval', { interval: +$('cfg_log_interval').value });
			showStatus('bus_save_status', 'Bus & log interval saved.', false);
		} else {
			showStatus('bus_save_status', 'Save failed.', true);
		}
	};

	async function loadApSSID() {
		const d = await getJSON('/apSSID.json');
		if (d && d.ssid) {
			$('val_ap_ssid').textContent = d.ssid;
			$('cfg_ap_ssid_input').value = d.ssid;
		}
	}

	async function loadWifiInfo() {
		const d = await getJSON('/wifiConnectInfo.json');
		const badge = $('hdr_wifi_sta');
		const hudNet = $('hud_net_sm');
		if (d && d.ap) {
			if (badge) badge.textContent = 'STA: ' + d.ip;
			if (hudNet) hudNet.textContent = d.ip;
			if ($('cfg_wifi_ssid')) $('cfg_wifi_ssid').value = d.ap;
		} else {
			if (badge) badge.textContent = 'AP: 192.168.0.1';
			if (hudNet) hudNet.textContent = '192.168.0.1';
		}
	}

	window.scanWifiNetworks = async () => {
		const btn = $('btn_wifi_scan');
		const list = $('wifi_scan_list');
		if (!list) return;
		if (btn) { btn.disabled = true; btn.textContent = 'Scanning...'; }
		const nets = await getJSON('/api/wifi/scan');
		if (btn) { btn.disabled = false; btn.textContent = 'Scan'; }
		if (!Array.isArray(nets) || !nets.length) {
			list.style.display = 'none';
			return toast('No Wi-Fi networks found.', true);
		}
		list.innerHTML = nets.map(n =>
			`<button type="button" class="scan-item" data-ssid="${esc(n.ssid)}">
				<span>${esc(n.ssid)}</span>
				<span class="scan-meta">${n.rssi} dBm ${n.auth ? '&#128274;' : 'Open'}</span>
			</button>`
		).join('');
		list.querySelectorAll('.scan-item').forEach(item => {
			item.onclick = () => {
				$('cfg_wifi_ssid').value = item.dataset.ssid;
				list.style.display = 'none';
				$('cfg_wifi_pwd').focus();
			};
		});
		list.style.display = 'block';
	};

	window.exportConfigBackup = async () => {
		const [rtu, tcp, bacnet, mqtt, shift, logInt, ap] = await Promise.all([
			getJSON('/modbusConfig.json'),
			getJSON('/api/automation/modbus_tcp'),
			getJSON('/api/automation/bacnet'),
			getJSON('/mqttConfig.json'),
			getJSON('/api/automation/shift_report'),
			getJSON('/logInterval.json'),
			getJSON('/apSSID.json')
		]);
		const cfg = {
			exported_at: new Date().toISOString(),
			meter: {
				flow_unit: +$('cfg_flow_unit').value,
				total_unit: +$('cfg_total_unit').value,
				op_mode: +$('cfg_op_mode').value,
				scale_factor: parseFloat($('cfg_scale_factor').value)
			},
			relays: {
				r1_mode: +$('cfg_r1_mode').value, r1_sp: parseFloat($('cfg_r1_sp').value),
				r2_mode: +$('cfg_r2_mode').value, r2_sp: parseFloat($('cfg_r2_sp').value)
			},
			modbus_rtu: rtu, modbus_tcp: tcp, bacnet, mqtt, shift_report: shift, log_interval: logInt, ap
		};
		const a = document.createElement('a');
		a.href = URL.createObjectURL(new Blob([JSON.stringify(cfg, null, 2)], { type: 'application/json' }));
		a.download = `flowmeter_config_${new Date().toISOString().slice(0, 10)}.json`;
		a.click();
		toast('Config backup downloaded.');
	};

	window.connectWifiStation = async (e) => {
		e.preventDefault();
		const ssid = $('cfg_wifi_ssid').value.trim();
		const pwd = $('cfg_wifi_pwd').value.trim();
		if (!ssid) return showStatus('wifi_status_msg', 'SSID required.', true);
		showStatus('wifi_status_msg', `Connecting to ${ssid}...`, false);
		await fetch('/wifiConnect.json', { method: 'POST', headers: { 'my-connect-ssid': ssid, 'my-connect-pwd': pwd } });
		clearInterval(wifiTimer);
		let tries = 0;
		wifiTimer = setInterval(async () => {
			tries++;
			const r = await api('/wifiConnectStatus', { method: 'POST', body: 'wifi_connect_status' });
			if (r.ok && r.data) {
				if (r.data.wifi_connect_status === 3) {
					clearInterval(wifiTimer);
					await loadWifiInfo();
					const ip = ($('hdr_wifi_sta')?.textContent || '').replace(/^STA:\s*/i, '').trim();
					const okMsg = ip ? `Connected to ${ssid} (${ip})` : `Connected to ${ssid}!`;
					showStatus('wifi_status_msg', okMsg, false);
					toast(okMsg);
				} else if (r.data.wifi_connect_status === 2 || tries > 15) {
					clearInterval(wifiTimer);
					const errMsg = `Failed to connect to ${ssid} — check password.`;
					showStatus('wifi_status_msg', errMsg, true);
					toast(errMsg, true);
				}
			}
		}, 2000);
	};

	window.disconnectWifi = async () => {
		await api('/wifiDisconnect.json', { method: 'DELETE' });
		showStatus('wifi_status_msg', 'Disconnected. SoftAP active.', false);
		setTimeout(() => location.reload(), 1500);
	};

	window.saveApCredentials = async (e) => {
		e.preventDefault();
		const ssid = $('cfg_ap_ssid_input').value.trim();
		const pwd = $('cfg_ap_pwd_input').value.trim();
		if (pwd.length > 0 && pwd.length < 8) return showStatus('ap_creds_status', 'Min 8 chars or blank.', true);
		const r = await postJSON('/api/settings/ap_creds', { ssid, password: pwd });
		if (r.ok) {
			const msg = `SoftAP saved! Connect to "${ssid || 'SoftAP'}" at 192.168.0.1`;
			showStatus('ap_creds_status', msg, false);
			toast(msg);
			setTimeout(() => location.reload(), 3000);
		} else {
			showStatus('ap_creds_status', 'Failed to update SoftAP credentials.', true);
			toast('SoftAP update failed.', true);
		}
	};

	window.changeAdminPassword = async (e) => {
		e.preventDefault();
		const cur = $('sec_current_pwd').value;
		const nw = $('sec_new_pwd').value;
		if (nw !== $('sec_confirm_pwd').value) return showStatus('pwd_change_status', 'Passwords do not match.', true);
		const r = await postJSON('/api/auth/change_password', { current_password: cur, new_password: nw });
		if (r.ok) {
			showStatus('pwd_change_status', 'Password updated!', false);
			$('sec_current_pwd').value = $('sec_new_pwd').value = $('sec_confirm_pwd').value = '';
		} else {
			showStatus('pwd_change_status', r.data?.message || 'Current password incorrect.', true);
		}
	};

	/* ---------- OTA Firmware Upload ---------- */
	window.handleOtaFileSelect = () => {
		const input = $('ota_file_input');
		if (!input.files?.length) return;
		const file = input.files[0];
		$('ota_file_label').textContent = `${file.name} (${fmtBytes(file.size)})`;
		$('ota_progress_wrap').style.display = 'block';

		const fd = new FormData();
		fd.append('file', file, file.name);
		const xhr = new XMLHttpRequest();
		xhr.upload.onprogress = (e) => {
			if (e.lengthComputable) {
				const pct = Math.round((e.loaded / e.total) * 100);
				$('ota_progress_bar').style.width = pct + '%';
				$('ota_status_text').textContent = `Uploading: ${pct}%`;
			}
		};
		xhr.open('POST', '/OTAupdate', true);
		xhr.onload = pollOta;
		xhr.onerror = () => { $('ota_status_text').innerHTML = '<span class="err-txt">Upload failed.</span>'; };
		xhr.send(fd);
	};

	function pollOta() {
		api('/OTAstatus', { method: 'POST', body: 'ota_update_status' }).then(r => {
			if (r.ok && r.data?.ota_update_status === 1) {
				let sec = 10;
				const tick = () => {
					$('ota_status_text').innerHTML = `<span class="ok-txt">Flashed! Rebooting in ${sec}s...</span>`;
					if (--sec <= 0) location.reload(); else setTimeout(tick, 1000);
				};
				tick();
			} else if (r.ok && r.data?.ota_update_status === -1) {
				$('ota_status_text').innerHTML = '<span class="err-txt">Verification failed.</span>';
			} else {
				setTimeout(pollOta, 1000);
			}
		});
	}

	function initPasswordEyes() {
		const eyeOpen = '<svg class="ico" viewBox="0 0 24 24"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
		const eyeOff = '<svg class="ico" viewBox="0 0 24 24"><path d="M17.94 17.94A10.94 10.94 0 0 1 12 20c-7 0-11-8-11-8a21.77 21.77 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a21.8 21.8 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
		document.querySelectorAll('input[type="password"]').forEach(inp => {
			if (inp.parentElement?.classList.contains('pwd-wrap')) return;
			const wrap = document.createElement('div');
			wrap.className = 'pwd-wrap';
			inp.parentNode.insertBefore(wrap, inp);
			wrap.appendChild(inp);
			const btn = document.createElement('button');
			btn.type = 'button';
			btn.className = 'pwd-eye';
			btn.setAttribute('aria-label', 'Show password');
			btn.innerHTML = eyeOpen;
			btn.onclick = () => {
				const show = inp.type === 'password';
				inp.type = show ? 'text' : 'password';
				btn.innerHTML = show ? eyeOff : eyeOpen;
			};
			wrap.appendChild(btn);
		});
	}

	/* ---------- Boot ---------- */
	document.addEventListener('DOMContentLoaded', () => {
		initPasswordEyes();
		let savedTheme = 'dark';
		try { savedTheme = localStorage.getItem('fm_theme') || 'dark'; } catch (_) {}
		applyTheme(savedTheme);

		initWebSocket();
		setTimeout(() => postJSON('/syncTime', { timestamp: Date.now() }).catch(() => {}).finally(() => loadWifiInfo()), 300);
		setTimeout(() => { pollFleet(); setInterval(pollFleet, 3000); }, 600);
		initChartEvents();

		$('filter_from')?.addEventListener('change', renderLogs);
		$('filter_to')?.addEventListener('change', renderLogs);
		window.addEventListener('resize', () => {
			if ($('tab_reports').classList.contains('active-tab')) { resizeCanvas(); drawChart(); }
		});
		const initHash = location.hash.replace('#', '');
		if (HASH_TAB[initHash] && HASH_TAB[initHash] !== 'tab_monitor') jumpTab(HASH_TAB[initHash]);

		document.addEventListener('keydown', (e) => {
			if (e.key === 'Escape') { closeConfirmModal(); closeSettingsAuthModal(); return; }
			if (/INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName) || e.ctrlKey || e.metaKey || e.altKey) return;
			if (e.key === '1') jumpTab('tab_monitor');
			else if (e.key === '2') jumpTab('tab_reports');
			else if (e.key === '3') jumpTab('tab_automation');
			else if (e.key === '4') jumpTab('tab_settings');
			else if (e.key === 't' || e.key === 'T') toggleTheme();
		});
	});
})();
